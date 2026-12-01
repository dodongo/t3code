import { RunId, type ThreadId } from "@t3tools/contracts";
import { subagentResultForRun } from "@t3tools/provider-core/server/subagentProjection";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import {
  type ProjectionStoreV2Error,
  ProjectionStoreV2,
} from "../orchestration-v2/ProjectionStore.ts";

export interface CompletedReply {
  readonly runId: RunId;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc;
  readonly text: string;
}

interface ForkReadModelShape {
  readonly recentCompletedReplies: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<CompletedReply>, SqlError | ProjectionStoreV2Error>;
  readonly latestChildRunStart: (
    parentThreadId: ThreadId,
    profile: string,
  ) => Effect.Effect<number | undefined, SqlError>;
}

export class ForkReadModel extends Context.Service<ForkReadModel, ForkReadModelShape>()(
  "t3/fork/ForkReadModel",
) {
  static readonly live = Layer.effect(
    this,
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const store = yield* ProjectionStoreV2;
      return ForkReadModel.of({
        recentCompletedReplies: Effect.fn("ForkReadModel.recentCompletedReplies")(
          function* (threadId, limit) {
            if (!Number.isSafeInteger(limit) || limit < 1) return [];
            const candidates = yield* sql<{ readonly run_id: string }>`
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND status = 'completed' AND completed_at IS NOT NULL
          ORDER BY ordinal DESC LIMIT ${limit}
        `.pipe(readOnly);
            if (candidates.length === 0) return [];
            const ids = candidates.map(({ run_id }) => RunId.make(run_id));
            const { runs, ...replies } = yield* store.getThreadRecords(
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
            const runById = new Map(runs.map((run) => [run.id, run]));
            return ids.flatMap((runId) => {
              const run = runById.get(runId);
              if (run?.status !== "completed" || run.completedAt === null) return [];
              const { text } = subagentResultForRun({ ...replies, providerTurns: [] }, run);
              return [{ runId, startedAt: run.startedAt, completedAt: run.completedAt, text }];
            });
          },
        ),
        latestChildRunStart: Effect.fn("ForkReadModel.latestChildRunStart")(
          function* (parentThreadId, profile) {
            const [latest] = yield* sql<{ readonly start_sequence: number }>`
          SELECT MIN(e.sequence) AS start_sequence
          FROM orchestration_events e
          JOIN orchestration_v2_projection_threads t ON t.thread_id = e.stream_id
          WHERE e.aggregate_kind = 'thread' AND e.application_event_version = 2
            AND json_extract(t.payload_json, '$.lineage.parentThreadId') = ${parentThreadId}
            AND json_extract(t.payload_json, '$.delegationProfile') = ${profile}
            AND e.event_type IN ('run.created', 'run.updated')
            AND json_extract(e.payload_json, '$.status') = 'running'
            AND json_extract(e.payload_json, '$.startedAt') IS NOT NULL
          GROUP BY e.stream_id, json_extract(e.payload_json, '$.id')
          ORDER BY start_sequence DESC LIMIT 1
        `.pipe(readOnly);
            return latest?.start_sequence;
          },
        ),
      });
    }),
  );
}
