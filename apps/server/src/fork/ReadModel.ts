import { RunId, type ThreadId } from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

export interface CompletedRun {
  readonly id: RunId;
  readonly ordinal: number;
  readonly startedAt: number | null;
  readonly completedAt: number;
}

export class ForkReadModel extends Context.Service<
  ForkReadModel,
  {
    readonly thread: (id: ThreadId) => Effect.Effect<
      {
        readonly profile: string | undefined;
        readonly parentThreadId: ThreadId | null;
      },
      Error
    >;
    readonly completedRuns: (
      id: ThreadId,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<CompletedRun>, Error>;
    readonly latestChildRunStart: (
      parent: ThreadId,
      profile: string,
      after: number,
    ) => Effect.Effect<number, Error>;
    readonly finalReplies: (
      id: ThreadId,
      runs: ReadonlyArray<RunId>,
    ) => Effect.Effect<ReadonlyArray<string>, Error>;
  }
>()("t3/fork/ReadModel/ForkReadModel") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      return {
        thread: Effect.fn("ForkReadModel.thread")(function* (id) {
          const { thread } = yield* store.getThreadRecords(id, []);
          return {
            profile: thread.delegationProfile,
            parentThreadId: thread.lineage.parentThreadId,
          };
        }),
        completedRuns: Effect.fn("ForkReadModel.completedRuns")(function* (threadId, limit) {
          const rows = yield* sql<{
            id: string;
            ordinal: number;
            started_at: string | null;
            completed_at: string;
          }>`
          SELECT run_id AS id, ordinal, json_extract(payload_json, '$.startedAt') AS started_at, completed_at
          FROM orchestration_v2_projection_runs INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE thread_id = ${threadId} AND status = 'completed' AND completed_at IS NOT NULL
          ORDER BY completed_at DESC, ordinal DESC LIMIT ${limit}
        `.pipe(readOnly);
          return rows.map((row) => ({
            id: RunId.make(row.id),
            ordinal: row.ordinal,
            startedAt:
              row.started_at === null
                ? null
                : DateTime.toEpochMillis(DateTime.makeUnsafe(row.started_at)),
            completedAt: DateTime.toEpochMillis(DateTime.makeUnsafe(row.completed_at)),
          }));
        }),
        latestChildRunStart: Effect.fn("ForkReadModel.latestChildRunStart")(
          function* (parent, profile, after) {
            const [start] = yield* sql<{ started_at: string | null }>`
          SELECT MAX(json_extract(r.payload_json, '$.startedAt')) AS started_at
          FROM orchestration_v2_projection_subagents s
          JOIN orchestration_v2_projection_threads t ON t.thread_id = s.child_thread_id
          JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_status_idx
            ON r.thread_id = t.thread_id
          WHERE s.thread_id = ${parent} AND s.origin = 'app_owned'
            AND json_extract(t.payload_json, '$.delegationProfile') = ${profile}
            AND json_extract(r.payload_json, '$.startedAt') > ${DateTime.formatIso(DateTime.makeUnsafe(after))}
        `.pipe(readOnly);
            return start?.started_at == null
              ? 0
              : DateTime.toEpochMillis(DateTime.makeUnsafe(start.started_at));
          },
        ),
        finalReplies: Effect.fn("ForkReadModel.finalReplies")(function* (threadId, ids) {
          const records = yield* store.getThreadRecords(
            threadId,
            ["runs", "messages", "turnItems"],
            {
              runIds: ids,
              messageRoles: ["assistant"],
              messageRunIds: ids,
              turnItemTypes: ["assistant_message"],
              turnItemRunIds: ids,
            },
          );
          return ids.map((id) => {
            const run = records.runs.find((entry) => entry.id === id);
            return run === undefined
              ? ""
              : subagentResultForRun(
                  { messages: records.messages, turnItems: records.turnItems, providerTurns: [] },
                  run,
                ).text;
          });
        }),
      } satisfies ForkReadModel["Service"];
    }),
  ).pipe(Layer.provide(ProjectionStore.layer));
}
