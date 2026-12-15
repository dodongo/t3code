import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { NodeId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { SqlClient } from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { runForkMigrations } from "../persistence/runForkMigrations.ts";
import { DelegatedTaskDeadlines } from "./DelegatedTaskDeadlines.ts";

const task = NodeId.make("task");
const child = ThreadId.make("child");
const deadline = 1_800_000_000_123;
const layer = DelegatedTaskDeadlines.layer.pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

it.effect("persists independent task deadlines across service restarts", () =>
  Effect.gen(function* () {
    yield* runForkMigrations();
    const other = NodeId.make("other");
    const store = yield* DelegatedTaskDeadlines;
    assert.isNull(yield* store.get(task));
    yield* store.set(task, child, deadline);
    assert.equal(yield* store.get(task), deadline);
    yield* store.set(other, child, deadline + 1);
    yield* store.set(task, child, deadline - 1);
    const fresh = yield* DelegatedTaskDeadlines.pipe(
      Effect.provide(Layer.fresh(DelegatedTaskDeadlines.layer)),
    );
    assert.equal(yield* fresh.get(task), deadline - 1);
    assert.equal(yield* fresh.get(other), deadline + 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads committed deadlines while a writer transaction is open", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-deadlines-" });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* runForkMigrations();
      const store = yield* DelegatedTaskDeadlines;
      yield* store.set(task, child, deadline);
      assert.equal(yield* store.get(task), deadline);

      const opened = yield* Deferred.make<void>();
      const reader = yield* Deferred.await(opened).pipe(
        Effect.andThen(store.get(task)),
        Effect.forkChild,
      );
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE fork_task_deadlines SET deadline_ms = ${deadline + 1}`;
          yield* Deferred.succeed(opened, undefined);
          assert.equal(yield* Fiber.join(reader), deadline);
        }),
      );
      assert.equal(yield* store.get(task), deadline + 1);
    }).pipe(
      Effect.provide(
        DelegatedTaskDeadlines.layer.pipe(
          Layer.provideMerge(
            NodeSqliteClient.layer({
              filename: path.join(directory, "state.sqlite"),
              readerWorker: true,
              writerWorker: true,
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("notifies subscribers only after successful deadline writes", () =>
  Effect.gen(function* () {
    yield* runForkMigrations();
    const store = yield* DelegatedTaskDeadlines;
    const observe = store.changes.pipe(
      Stream.mapEffect((id) => Effect.map(store.get(task), (value) => ({ id, value }))),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped({ startImmediately: true }),
    );
    const first = yield* observe;
    const second = yield* observe;
    yield* Effect.flip(store.set(task, ThreadId.make("rejected"), 0.5));
    yield* store.withLock(child, store.set(task, child, deadline));
    assert.deepEqual(yield* Fiber.join(first), [{ id: child, value: deadline }]);
    assert.deepEqual(yield* Fiber.join(second), [{ id: child, value: deadline }]);
    const update = yield* observe;
    yield* store.set(task, child, deadline + 1);
    assert.deepEqual(yield* Fiber.join(update), [{ id: child, value: deadline + 1 }]);
  }).pipe(Effect.provide(layer)),
);
