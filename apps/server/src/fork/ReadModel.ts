import { RunId, type ThreadId } from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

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
    readonly completedReviewRuns: (
      id: ThreadId,
      parent: ThreadId,
      advisorProfile: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<RunId>, Error>;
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
        completedReviewRuns: Effect.fn("ForkReadModel.completedReviewRuns")(
          function* (threadId, parent, advisorProfile, limit) {
            const rows = yield* sql<{ id: string }>`
            SELECT run_id AS id
            FROM orchestration_v2_projection_runs INDEXED BY orchestration_v2_projection_runs_thread_status_idx
            WHERE thread_id = ${threadId} AND status = 'completed' AND rowid > (
              SELECT COALESCE(MAX(r.rowid), 0)
              FROM orchestration_v2_projection_subagents s
              JOIN orchestration_v2_projection_threads t ON t.thread_id = s.child_thread_id
              JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                ON r.thread_id = t.thread_id AND r.status = 'completed'
              WHERE s.thread_id = ${parent} AND s.origin = 'app_owned'
                AND json_extract(t.payload_json, '$.delegationProfile') = ${advisorProfile}
            )
            ORDER BY ordinal DESC LIMIT ${limit}
          `.pipe(readOnly);
            return rows.map(({ id }) => RunId.make(id));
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
