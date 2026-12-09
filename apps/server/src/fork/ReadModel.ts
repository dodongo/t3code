import { OrchestrationV2ProviderFailure, RunId, ThreadId } from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/** How a delegated run on a profile ended, newest first, with the provider failure a failed run recorded. */
export interface ProfileRunOutcome {
  readonly status: "completed" | "failed";
  readonly completedAt: DateTime.Utc;
  readonly failure: OrchestrationV2ProviderFailure | undefined;
}

const decodeErrorItem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ failure: OrchestrationV2ProviderFailure })),
);

export class ForkReadModel extends Context.Service<
  ForkReadModel,
  {
    readonly thread: (id: ThreadId) => Effect.Effect<
      {
        readonly profile: string | undefined;
        readonly parentThreadId: ThreadId | null;
        readonly isDelegatedChild: boolean;
      },
      Error
    >;
    readonly latestParentThreadSendAt: (
      threadId: ThreadId,
      parentThreadId: ThreadId,
      startedAt: DateTime.Utc,
    ) => Effect.Effect<number | null, SqlError>;
    readonly latestHumanMessageAt: (threadId: ThreadId) => Effect.Effect<number | null, SqlError>;
    readonly completedReviewRuns: (
      id: ThreadId,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<RunId>, Error>;
    readonly completedChildReviewRuns: (
      parent: ThreadId,
      profiles: ReadonlyArray<string>,
      limit: number,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly threadId: ThreadId; readonly runId: RunId }>,
      Error
    >;
    readonly finalReplies: (
      id: ThreadId,
      runs: ReadonlyArray<RunId>,
    ) => Effect.Effect<ReadonlyArray<string>, Error>;
    readonly recentProfileOutcomes: (
      profile: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ProfileRunOutcome>, Error>;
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
            isDelegatedChild: thread.lineage.relationshipToParent === "subagent",
          };
        }),
        latestParentThreadSendAt: Effect.fn("ForkReadModel.latestParentThreadSendAt")(
          function* (threadId, parentThreadId, startedAt) {
            const [message] = yield* sql<{ readonly created_at: string }>`
              SELECT created_at FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId}
                AND role = 'user' AND created_at >= ${DateTime.formatIso(startedAt)}
                AND message_id GLOB 'message:mcp:*:thread-send:*'
                AND json_extract(payload_json, '$.createdBy') = 'agent'
                AND json_extract(payload_json, '$.creationSource') = 'mcp'
                AND json_extract(payload_json, '$.senderThreadId') = ${parentThreadId}
              ORDER BY created_at DESC, message_id DESC LIMIT 1
            `.pipe(readOnly);
            return message === undefined
              ? null
              : DateTime.toEpochMillis(DateTime.makeUnsafe(message.created_at));
          },
        ),
        latestHumanMessageAt: Effect.fn("ForkReadModel.latestHumanMessageAt")(function* (threadId) {
          const [message] = yield* sql<{ readonly created_at: string }>`
            SELECT created_at FROM orchestration_v2_projection_messages
            WHERE thread_id = ${threadId}
              AND role = 'user'
              AND COALESCE(json_extract(payload_json, '$.createdBy'), 'user') = 'user'
              AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
              AND json_extract(payload_json, '$.delegatedCompletion') IS NULL
            ORDER BY created_at DESC, message_id DESC LIMIT 1
          `.pipe(readOnly);
          return message === undefined
            ? null
            : DateTime.toEpochMillis(DateTime.makeUnsafe(message.created_at));
        }),
        completedReviewRuns: Effect.fn("ForkReadModel.completedReviewRuns")(
          function* (threadId, limit) {
            const rows = yield* sql<{ id: string }>`
            SELECT run_id AS id
            FROM orchestration_v2_projection_runs INDEXED BY orchestration_v2_projection_runs_thread_status_idx
            WHERE thread_id = ${threadId} AND status = 'completed'
            ORDER BY ordinal DESC LIMIT ${limit}
          `.pipe(readOnly);
            return rows.map(({ id }) => RunId.make(id));
          },
        ),
        completedChildReviewRuns: Effect.fn("ForkReadModel.completedChildReviewRuns")(
          function* (parent, profiles, limit) {
            if (profiles.length === 0) return [];
            const rows = yield* sql<{ threadId: string; runId: string }>`
            WITH children AS (
              SELECT DISTINCT child_thread_id
              FROM orchestration_v2_projection_subagents INDEXED BY orchestration_v2_projection_subagents_thread_idx
              WHERE thread_id = ${parent} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
            ), reviewers AS (
              SELECT t.thread_id
              FROM children c
              CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = c.child_thread_id
              WHERE t.deleted_at IS NULL
                AND json_extract(t.payload_json, '$.delegationProfile') IN ${sql.in(profiles)}
            )
            SELECT t.thread_id AS threadId, r.run_id AS runId
            FROM reviewers t
            CROSS JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              ON r.thread_id = t.thread_id AND r.status = 'completed'
            ORDER BY r.rowid DESC LIMIT ${limit}
          `.pipe(readOnly);
            return rows.map(({ threadId, runId }) => ({
              threadId: ThreadId.make(threadId),
              runId: RunId.make(runId),
            }));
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
        recentProfileOutcomes: Effect.fn("ForkReadModel.recentProfileOutcomes")(
          function* (profile, limit) {
            const rows = yield* sql<{
              readonly status: "completed" | "failed";
              readonly completedAt: string;
              readonly error: string | null;
            }>`
            SELECT r.status AS status, r.completed_at AS completedAt,
              CASE WHEN r.status = 'failed' THEN (
                SELECT i.payload_json
                FROM orchestration_v2_projection_turn_items i INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
                WHERE i.run_id = r.run_id AND i.type = 'error'
                ORDER BY i.ordinal DESC LIMIT 1
              ) END AS error
            FROM orchestration_v2_projection_threads t
            CROSS JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              ON r.thread_id = t.thread_id AND r.status IN ('completed', 'failed')
            WHERE t.deleted_at IS NULL
              AND json_extract(t.payload_json, '$.delegationProfile') = ${profile}
              AND r.completed_at IS NOT NULL
            ORDER BY r.completed_at DESC LIMIT ${limit}
          `.pipe(readOnly);
            return rows.map(({ status, completedAt, error }) => ({
              status,
              completedAt: DateTime.makeUnsafe(completedAt),
              failure:
                error === null
                  ? undefined
                  : Option.getOrUndefined(
                      Option.map(decodeErrorItem(error), (item) => item.failure),
                    ),
            }));
          },
        ),
      } satisfies ForkReadModel["Service"];
    }),
  ).pipe(Layer.provide(ProjectionStore.layer));
}
