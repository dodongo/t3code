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
  readonly sequence: number;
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
            sequence: number;
            started_at: string | null;
            completed_at: string;
          }>`
          SELECT r.run_id AS id, e.sequence,
            json_extract(e.payload_json, '$.startedAt') AS started_at,
            json_extract(e.payload_json, '$.completedAt') AS completed_at
          FROM orchestration_events e
          JOIN orchestration_v2_projection_runs r
            ON r.run_id = json_extract(e.payload_json, '$.id') AND r.thread_id = e.stream_id
          WHERE e.stream_id = ${threadId} AND e.aggregate_kind = 'thread'
            AND e.application_event_version = 2 AND e.event_type IN ('run.created', 'run.updated')
            AND json_extract(e.payload_json, '$.status') = 'completed' AND r.status = 'completed'
            AND json_extract(e.payload_json, '$.completedAt') IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM orchestration_events prior
              WHERE prior.stream_id = e.stream_id AND prior.aggregate_kind = 'thread'
                AND prior.application_event_version = 2 AND prior.sequence < e.sequence
                AND prior.event_type IN ('run.created', 'run.updated')
                AND json_extract(prior.payload_json, '$.id') = r.run_id
                AND json_extract(prior.payload_json, '$.status') = 'completed')
          ORDER BY e.sequence DESC LIMIT ${limit}
        `.pipe(readOnly);
          return rows.map((row) => ({
            id: RunId.make(row.id),
            sequence: row.sequence,
            startedAt:
              row.started_at === null
                ? null
                : DateTime.toEpochMillis(DateTime.makeUnsafe(row.started_at)),
            completedAt: DateTime.toEpochMillis(DateTime.makeUnsafe(row.completed_at)),
          }));
        }),
        latestChildRunStart: Effect.fn("ForkReadModel.latestChildRunStart")(
          function* (parent, profile, after) {
            const [start] = yield* sql<{ sequence: number }>`
          SELECT e.sequence
          FROM orchestration_events e
          JOIN orchestration_v2_projection_threads t ON t.thread_id = e.stream_id
          JOIN orchestration_v2_projection_subagents s ON s.child_thread_id = t.thread_id
          WHERE s.thread_id = ${parent} AND s.origin = 'app_owned'
            AND json_extract(t.payload_json, '$.delegationProfile') = ${profile}
            AND e.aggregate_kind = 'thread' AND e.application_event_version = 2
            AND e.sequence > ${after} AND e.event_type = 'provider-turn.updated'
            AND json_extract(e.payload_json, '$.startedAt') IS NOT NULL
            AND json_extract(e.payload_json, '$.status') IN ('running', 'completed', 'interrupted', 'failed')
            AND json_extract(e.payload_json, '$.runAttemptId') IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM orchestration_events prior
              WHERE prior.stream_id = e.stream_id AND prior.aggregate_kind = 'thread'
                AND prior.application_event_version = 2 AND prior.sequence < e.sequence
                AND prior.event_type = 'provider-turn.updated'
                AND json_extract(prior.payload_json, '$.runAttemptId') = json_extract(e.payload_json, '$.runAttemptId')
                AND json_extract(prior.payload_json, '$.startedAt') IS NOT NULL
                AND json_extract(prior.payload_json, '$.status') IN ('running', 'completed', 'interrupted', 'failed'))
          ORDER BY e.sequence DESC LIMIT 1
        `.pipe(readOnly);
            return start?.sequence ?? 0;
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
