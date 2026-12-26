import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

/** How a delegated run on a profile ended, with the provider failure a failed run recorded. */
export interface ProfileRunOutcome {
  readonly status: "completed" | "failed";
  readonly at: DateTime.Utc;
  readonly failure: OrchestrationV2ProviderFailure | undefined;
}

interface ReviewTask {
  readonly id: string;
  readonly profile: string;
  readonly prompt: string;
  readonly status: string;
  readonly result: string | null;
}

const decodeSelection = Schema.decodeOption(Schema.fromJsonString(ModelSelection));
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
        readonly providerInstanceId: ProviderInstanceId;
        readonly model: string;
      },
      Error
    >;
    readonly latestParentAssignment: (
      threadId: ThreadId,
      parentThreadId: ThreadId,
      startedAt: DateTime.Utc,
    ) => Effect.Effect<
      { startedAt: number; limitSeconds: number | null } | null,
      SqlError.SqlError
    >;
    readonly latestHumanMessageAt: (
      threadId: ThreadId,
    ) => Effect.Effect<number | null, SqlError.SqlError>;
    readonly completedReviewRuns: (
      id: ThreadId,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<RunId>, Error>;
    readonly reviewExecution: (id: string) => Effect.Effect<
      | {
          readonly selection: ModelSelection;
          readonly preference: number | null;
          readonly mainFallback: boolean;
        }
      | undefined,
      SqlError.SqlError
    >;
    readonly childReviewTasks: (
      parent: ThreadId,
      profiles: ReadonlyArray<string>,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ReviewTask>, SqlError.SqlError>;
    readonly finalReplies: (
      id: ThreadId,
      runs: ReadonlyArray<RunId>,
    ) => Effect.Effect<ReadonlyArray<string>, Error>;
    /** A profile's newest ended runs on an instance, and when its newest active run since `activeSince` started. */
    readonly recentProfileOutcomes: (input: {
      readonly profile: string;
      readonly providerInstanceId: ProviderInstanceId;
      readonly model: string;
      readonly limit: number;
      readonly activeSince: DateTime.Utc;
    }) => Effect.Effect<
      {
        readonly ended: ReadonlyArray<ProfileRunOutcome>;
        readonly latestActiveAt: DateTime.Utc | undefined;
      },
      Error
    >;
  }
>()("t3/fork/ReadModel/ForkReadModel") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      return {
        thread: Effect.fn("ForkReadModel.thread")(function* (id) {
          const { thread } = yield* store.getThreadRecords(id, []);
          return {
            profile: thread.delegationProfile,
            parentThreadId: thread.lineage.parentThreadId,
            isDelegatedChild: thread.lineage.relationshipToParent === "subagent",
            model: thread.modelSelection.model,
            providerInstanceId: thread.modelSelection.instanceId,
          };
        }),
        latestParentAssignment: Effect.fn("ForkReadModel.latestParentAssignment")(
          function* (threadId, parentThreadId, startedAt) {
            const [message] = yield* sql<{
              readonly delivered_at: string;
              readonly limitSeconds: number | null;
            }>`
              SELECT json_extract(i.payload_json, '$.startedAt') AS delivered_at,
                     json_extract(m.payload_json, '$.timeLimitSeconds') AS limitSeconds
              FROM orchestration_v2_projection_messages m
              JOIN orchestration_v2_projection_turn_items i
                ON i.thread_id = m.thread_id AND i.type IN ('user_message', 'assistant_message')
                AND json_valid(i.payload_json) AND json_extract(i.payload_json, '$.messageId') = +m.message_id
              WHERE m.thread_id = ${threadId}
                AND m.role = 'user' AND m.created_at >= ${DateTime.formatIso(startedAt)}
                AND (m.message_id GLOB 'message:mcp:*:thread-send:*' OR m.message_id GLOB 'message:delegated-task:*')
                AND json_extract(m.payload_json, '$.createdBy') = 'agent'
                AND json_extract(m.payload_json, '$.creationSource') = 'mcp'
                AND json_extract(m.payload_json, '$.senderThreadId') = ${parentThreadId}
                AND json_extract(i.payload_json, '$.startedAt') IS NOT NULL
              ORDER BY delivered_at DESC, i.ordinal DESC LIMIT 1
            `.pipe(readOnly);
            return message === undefined
              ? null
              : {
                  startedAt: DateTime.toEpochMillis(DateTime.makeUnsafe(message.delivered_at)),
                  limitSeconds: message.limitSeconds,
                };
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
        reviewExecution: Effect.fn("ForkReadModel.reviewExecution")(function* (id) {
          const [row] = yield* sql<{
            selection: string;
            actual: string | null;
            preference: number | null;
            mainFallback: number | null;
          }>`
            SELECT json_extract(r.payload_json, '$.modelSelection') AS selection,
              CASE WHEN r.ordinal=1 THEN json_extract(r.payload_json, '$.profileLaunch.preference') END AS preference,
              CASE WHEN r.ordinal=1 AND json_extract(r.payload_json, '$.profileLaunch.preference') > 0
                THEN json_type(r.payload_json, '$.profileLaunch.mainFallback')='true' END AS mainFallback,
              (SELECT CASE WHEN p.status='completed' THEN json_extract(p.payload_json, '$.model') END
               FROM orchestration_v2_projection_provider_turns p INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
               WHERE p.run_attempt_id=json_extract(r.payload_json, '$.activeAttemptId')
                 AND p.thread_id=r.thread_id
               ORDER BY p.ordinal DESC LIMIT 1) AS actual
            FROM orchestration_v2_projection_subagents s
            JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_status_idx ON r.thread_id=s.child_thread_id
            WHERE s.subagent_id=${id} AND r.status='completed' AND r.completed_at<=s.completed_at
            ORDER BY r.ordinal DESC LIMIT 1
          `.pipe(readOnly);
          if (!row?.actual) return undefined;
          const selection = decodeSelection(row.selection);
          return Option.isSome(selection) && selection.value.model === row.actual
            ? {
                selection: selection.value,
                preference: row.preference,
                mainFallback: row.mainFallback === 1,
              }
            : undefined;
        }),
        childReviewTasks: Effect.fn("ForkReadModel.childReviewTasks")(
          function* (parent, profiles, limit) {
            if (profiles.length === 0) return [];
            return yield* sql<ReviewTask>`
              SELECT s.subagent_id AS id, json_extract(t.payload_json, '$.delegationProfile') AS profile,
                json_extract(s.payload_json, '$.prompt') AS prompt, s.status,
                json_extract(s.payload_json, '$.result') AS result
              FROM orchestration_v2_projection_subagents s INDEXED BY orchestration_v2_projection_subagents_thread_idx
              CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = s.child_thread_id
              WHERE s.thread_id = ${parent} AND s.origin = 'app_owned' AND t.deleted_at IS NULL
                AND json_extract(t.payload_json, '$.delegationProfile') IN ${sql.in(profiles)}
                AND json_extract(t.payload_json, '$.forkedFrom.type') = 'node'
                AND s.subagent_id = json_extract(t.payload_json, '$.forkedFrom.nodeId')
              ORDER BY s.started_at DESC, s.subagent_id DESC LIMIT ${limit}
            `.pipe(readOnly);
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
          const fork = records.thread.forkedFrom;
          const [original] =
            fork?.type !== "node"
              ? []
              : yield* sql<{ result: string | null; completedAt: string }>`
            SELECT json_extract(payload_json,'$.result') AS result, completed_at AS completedAt
            FROM orchestration_v2_projection_subagents
            WHERE subagent_id=${fork.nodeId} AND child_thread_id=${threadId} AND origin='app_owned'
              AND status='completed' AND completed_at IS NOT NULL
          `.pipe(readOnly);
          let counted = false;
          return ids.flatMap((id) => {
            const run = records.runs.find((entry) => entry.id === id);
            if (
              original?.result != null &&
              run !== undefined &&
              run.delegatedTaskId === undefined &&
              run.completedAt !== null &&
              DateTime.formatIso(run.completedAt) <= original.completedAt
            ) {
              if (counted) return [];
              counted = true;
              return original.result;
            }
            return run === undefined
              ? ""
              : subagentResultForRun(
                  { messages: records.messages, turnItems: records.turnItems, providerTurns: [] },
                  run,
                ).text;
          });
        }),
        recentProfileOutcomes: Effect.fn("ForkReadModel.recentProfileOutcomes")(function* ({
          profile,
          providerInstanceId,
          model,
          limit,
          activeSince,
        }) {
          const profileThread = sql`
            t.deleted_at IS NULL
            AND json_valid(t.payload_json)
            AND json_extract(t.payload_json, '$.delegationProfile') = ${profile}`;
          const onModel = sql`COALESCE(r.provider_instance_id, r.provider) = ${providerInstanceId}
            AND json_valid(r.payload_json)
            AND json_extract(r.payload_json, '$.modelSelection.model') = ${model}`;
          const rows = yield* sql<{
            readonly status: "completed" | "failed";
            readonly at: string;
            readonly error: string | null;
            readonly refused: number;
          }>`
            WITH recent AS MATERIALIZED (
              SELECT r.run_id AS runId, r.status AS status, r.completed_at AS at
              FROM orchestration_v2_projection_threads t
              CROSS JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                ON r.thread_id = t.thread_id AND r.status IN ('completed', 'failed')
              WHERE ${profileThread} AND ${onModel} AND r.completed_at IS NOT NULL
              UNION ALL
              SELECT NULL AS runId, 'failed' AS status, json_extract(f.value, '$.at') AS at
              FROM orchestration_v2_projection_threads t
              CROSS JOIN orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
                ON r.thread_id = t.thread_id AND r.ordinal = 1
              CROSS JOIN json_each(CASE WHEN json_valid(r.payload_json) THEN r.payload_json END, '$.profileLaunch.refused') f
              WHERE ${profileThread} AND f.type = 'object'
                AND json_extract(f.value, '$.selection.instanceId') = ${providerInstanceId}
                AND json_extract(f.value, '$.selection.model') = ${model}
                AND julianday(json_extract(f.value, '$.at')) IS NOT NULL
              ORDER BY at DESC LIMIT ${limit}
            )
            SELECT status, at, runId IS NULL AS refused,
              CASE WHEN status = 'failed' AND runId IS NOT NULL THEN (
                SELECT i.payload_json
                FROM orchestration_v2_projection_turn_items i INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
                WHERE i.run_id = recent.runId AND i.type = 'error'
                ORDER BY i.ordinal DESC LIMIT 1
              ) END AS error
            FROM recent
            ORDER BY at DESC
          `.pipe(readOnly);
          const [active] = yield* sql<{ readonly at: string | null }>`
            SELECT MAX(r.requested_at) AS at
            FROM orchestration_v2_projection_runs r INDEXED BY orchestration_v2_projection_runs_recovery_idx
            CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = r.thread_id
            WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
              AND ${onModel}
              AND r.requested_at >= ${DateTime.formatIso(activeSince)}
              AND ${profileThread}
          `.pipe(readOnly);
          return {
            ended: rows.map(({ status, at, error, refused }): ProfileRunOutcome => ({
              status,
              at: DateTime.makeUnsafe(at),
              failure: refused
                ? {
                    class: "provider_error",
                    code: null,
                    message: "Provider refused the profile before its first prompt.",
                    retryable: true,
                  }
                : error === null
                  ? undefined
                  : Option.getOrUndefined(
                      Option.map(decodeErrorItem(error), (item) => item.failure),
                    ),
            })),
            latestActiveAt: active?.at == null ? undefined : DateTime.makeUnsafe(active.at),
          };
        }),
      } satisfies ForkReadModel["Service"];
    }),
  ).pipe(Layer.provide(ProjectionStore.layer));
}
