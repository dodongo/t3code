import type { NodeId, ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

export class DelegatedTaskDeadlines extends Context.Service<
  DelegatedTaskDeadlines,
  {
    readonly get: (taskId: NodeId) => Effect.Effect<number | null, SqlError>;
    readonly set: (
      taskId: NodeId,
      childThreadId: ThreadId,
      deadlineMs: number,
    ) => Effect.Effect<void, SqlError>;
    readonly changes: Stream.Stream<ThreadId>;
    readonly withLock: KeyedLock.KeyedLock<ThreadId>["withLock"];
  }
>()("t3/fork/DelegatedTaskDeadlines") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const changes = yield* PubSub.unbounded<ThreadId>();
      const { withLock } = yield* KeyedLock.make<ThreadId>();
      return {
        withLock,
        changes: Stream.fromPubSub(changes),
        get: Effect.fn("DelegatedTaskDeadlines.get")(function* (taskId) {
          const [row] = yield* sql<{ readonly deadline_ms: number }>`
            SELECT deadline_ms FROM fork_task_deadlines WHERE task_id = ${taskId}`.pipe(readOnly);
          return row?.deadline_ms ?? null;
        }),
        set: Effect.fn("DelegatedTaskDeadlines.set")(function* (taskId, childThreadId, deadlineMs) {
          yield* sql`INSERT INTO fork_task_deadlines (task_id, deadline_ms)
            VALUES (${taskId}, ${deadlineMs})
            ON CONFLICT(task_id) DO UPDATE SET deadline_ms = excluded.deadline_ms`;
          yield* PubSub.publish(changes, childThreadId);
        }, Effect.uninterruptible),
      };
    }),
  );
}
