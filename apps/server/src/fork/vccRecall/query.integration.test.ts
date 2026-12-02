import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import { ChildProcessSpawner } from "effect/process";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import { runMigrations } from "../../persistence/Migrations.ts";
import { JqLimits } from "./jq.ts";
import { recall } from "./query.ts";

const database = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeServices.layer,
);
const caller = ThreadId.make("caller");
const time = "2026-11-01T00:00:00.000Z";

const setup = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${caller}, 'project', 'caller', 'pi', 'full-access', 'default', ${time}, ${time}, '{}')
  `;
});

const addItem = Effect.fnUntraced(function* (
  thread: string,
  id: string,
  type: string,
  body: object,
  provider?: string,
) {
  const sql = yield* SqlClient;
  const fields = { runId: null as string | null, ...body };
  const payload = {
    id,
    threadId: thread,
    nodeId: null,
    providerThreadId: provider ?? null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: time,
    completedAt: time,
    updatedAt: time,
    type,
    ...(type === "dynamic_tool" ? { toolName: null, input: null } : {}),
    ...(type === "compaction" ? { driver: null } : {}),
    ...(type === "user_message" ? { createdBy: "user", creationSource: "web" } : {}),
    ...fields,
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, provider_thread_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${id}, ${thread}, ${fields.runId}, ${provider ?? null}, 0, ${type}, 'completed', ${time}, ${JSON.stringify(payload)})
  `;
  return payload;
});

it.effect("recall: projects visible caller items with the documented shape", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "match", "dynamic_tool", { toolName: "read", output: "NEEDLE" });
    yield* addItem(caller, "miss", "compaction", { summary: "different" });
    yield* addItem("elsewhere", "other", "compaction", { summary: "needle" });
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('waiting-run', ${caller}, 1, 'pi', 'queued', ${time}, '{}')
    `;
    yield* addItem(caller, "held", "user_message", {
      runId: "waiting-run",
      messageId: "held",
      inputIntent: "queued_turn",
      text: "needle",
      attachments: [],
    });
    const result = yield* recall(caller, {
      filter:
        'select((.text // "") | ascii_downcase | contains("needle")) | {itemId, ordinal, harness, kind, toolName, mcpServer, mcpTool, isError, time, text: (.text | type)}',
    });
    assert.deepEqual(result.results, [
      {
        itemId: "match",
        ordinal: 0,
        kind: "dynamic_tool",
        harness: null,
        toolName: "read",
        mcpServer: null,
        mcpTool: null,
        isError: false,
        time,
        text: "string",
      },
    ]);
    assert.isTrue(result.scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: pages atomic output groups in both orders and skips an oversized group", () =>
  Effect.gen(function* () {
    yield* setup;
    for (const id of ["a", "b", "c", "d", "e", "f", "oversized"]) {
      yield* addItem(caller, id, "compaction", { summary: id });
    }
    const filter = 'if .itemId == "oversized" then "x" * 10000 else .itemId, ("x" * 1700) end';
    for (const order of ["asc", "desc"] as const) {
      let cursor: string | undefined;
      const ids: string[] = [];
      for (let page = 0; page < 3; page++) {
        const result = yield* recall(caller, { filter, order, ...(cursor && { cursor }) });
        assert.lengthOf(result.results, 4);
        ids.push(
          ...result.results.filter((x): x is string => typeof x === "string" && x.length === 1),
        );
        assert.isTrue(result.truncated === (page < 2 || order === "asc"));
        cursor = "next" in result ? result.next : undefined;
        assert.equal(cursor !== undefined, page < 2);
      }
      assert.deepEqual(
        ids,
        order === "asc" ? ["a", "b", "c", "d", "e", "f"] : ["f", "e", "d", "c", "b", "a"],
      );
    }
  }).pipe(Effect.provide(database)),
);

it.effect("recall: isolates jq input and preserves values before per-item errors", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "first" });
    yield* addItem(caller, "b", "compaction", { summary: "second" });
    const result = yield* recall(caller, {
      filter: '(.itemId, $ENV, env), (if .itemId == "b" then input else inputs end) # trailing',
    });
    assert.deepEqual(result.results, ["b", {}, {}, "a", {}, {}]);
    assert.deepEqual("errors" in result ? result.errors : undefined, {
      first: "input is not available",
      count: 2,
    });
    assert.isTrue(result.scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: rejects invalid, importing, including, and early-exiting filters", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "first" });
    for (const filter of [
      ". |",
      'import "foo" as $x; $x',
      'include "foo"; .',
      "halt",
      "halt_error(7)",
    ]) {
      const failure = yield* Effect.flip(recall(caller, { filter }));
      assert.propertyVal(failure, "code", "invalid_request");
      assert.match(String(failure.message), /jq: error|jq filter exited/);
    }
    const failure = yield* Effect.flip(recall(caller, { filter: ".", cursor: "bad" }));
    assert.propertyVal(failure, "code", "invalid_request");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: reports missing jq", () =>
  Effect.gen(function* () {
    yield* setup;
    const failure = yield* Effect.flip(recall(caller, { filter: "." })).pipe(
      Effect.provideService(SpawnExecutableResolution, async () => undefined),
    );
    assert.match(failure.message, /jq was not found/);
  }).pipe(Effect.provide(database)),
);

it.live("recall: resumes after a deadline and rejects an unfinished first item", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "slow" });
    yield* addItem(caller, "b", "compaction", { summary: "fast" });
    const filter = 'if .itemId == "b" then .itemId else range(1e12) end';
    const result = yield* recall(caller, { filter });
    assert.deepEqual(result.results, ["b"]);
    assert.isFalse(result.scannedAll);
    const cursor = "next" in result ? result.next : undefined;
    assert.isDefined(cursor);
    const failure = yield* Effect.flip(recall(caller, { filter, cursor: cursor! }));
    assert.match(failure.message, /too slow/);
  }).pipe(
    Effect.provideService(JqLimits, { deadlineMs: 150, rssKiB: 512 * 1024 }),
    Effect.provide(database),
  ),
);

it.live("recall: rejects excessive memory and interrupts active filters", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "memory" });
    const failure = yield* Effect.flip(
      recall(caller, { filter: "[range(900000)] | (length, range(1e12))" }),
    );
    assert.match(failure.message, /too much memory/);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
    const observed = ChildProcessSpawner.make((command) =>
      spawner.spawn(command).pipe(Effect.tap((child) => Deferred.succeed(spawned, child))),
    );
    const fiber = yield* Effect.forkChild(
      recall(caller, { filter: "range(1e12)" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observed),
      ),
    );
    const child = yield* Deferred.await(spawned);
    yield* Fiber.interrupt(fiber);
    yield* child.exitCode.pipe(Effect.exit);
    assert.deepEqual((yield* recall(caller, { filter: ".itemId" })).results, ["a"]);
  }).pipe(
    Effect.provideService(JqLimits, { deadlineMs: 1_000, rssKiB: 8 * 1024 }),
    Effect.provide(database),
  ),
);
