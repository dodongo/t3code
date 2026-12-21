import { CommandId, type OrchestrationV2Command, type ThreadId } from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadCommandExecutor } from "../orchestration-v2/ThreadCommandExecutor.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";

type Snooze = Extract<OrchestrationV2Command, { type: "thread.snooze" | "thread.unsnooze" }>;
const prefix = "automation-snooze:";

export const makeAutomationSnooze = Effect.gen(function* () {
  const scheduler = yield* Scheduler;
  const sql = yield* SqlClient;
  return (
    withLock: ThreadCommandExecutor["Service"]["withLock"],
    projections: Pick<ProjectionStoreV2Shape, "getThreadShell" | "getThread">,
    dispatch: (command: Snooze) => Effect.Effect<unknown, OrchestratorV2Error>,
  ) => {
    const managed = new Set<ThreadId>();
    let restored = false;
    const reconcile = Effect.fnUntraced(function* (threadId: ThreadId) {
      const shell = yield* projections.getThreadShell(threadId);
      if (!shell || shell.deletedAt || shell.archivedAt) {
        managed.delete(threadId);
        return;
      }
      const now = yield* DateTime.now;
      const asleep = shell.snoozedUntil != null && DateTime.isGreaterThan(shell.snoozedUntil, now);
      const [task] = yield* sql<{ due: string | null; blocked: number }>`
        SELECT MIN(next_run_at) AS due, MAX(last_run_status IN ('running', 'failed') OR last_run_queued = 1) AS blocked
        FROM scheduled_tasks WHERE enabled = 1 AND next_run_at IS NOT NULL
          AND project_id = ${shell.projectId} AND thread_id = ${threadId} AND thread_mode != 'new_thread'`.pipe(
        readOnly,
      );
      const completed = shell.latestRunCompletedAt;
      const due = task?.due;
      const eligible =
        due &&
        !task.blocked &&
        Date.parse(due) > DateTime.toEpochMillis(now) &&
        shell.status === "completed" &&
        completed &&
        shell.lastVisitedAt &&
        DateTime.isGreaterThanOrEqualTo(shell.lastVisitedAt, completed) &&
        (!shell.latestUserMessageAt ||
          DateTime.isLessThanOrEqualTo(shell.latestUserMessageAt, completed)) &&
        !shell.pinnedAt &&
        shell.settledOverride == null &&
        !shell.settledAt &&
        !shell.limitRecovery?.snooze &&
        !shell.activeRunId &&
        !shell.activityRunStatus &&
        !shell.handoffBlocked &&
        !shell.pendingRuntimeRequest &&
        !shell.hasActionableProposedPlan &&
        !shell.pendingGuestMessageCount &&
        !shell.runningSubagentCount &&
        !shell.pendingBackgroundTasks?.length;
      if (asleep) {
        if (eligible && DateTime.formatIso(shell.snoozedUntil) === due) return;
      } else {
        managed.delete(threadId);
        if (
          !eligible ||
          (shell.snoozedUntil && DateTime.isLessThanOrEqualTo(completed, shell.snoozedUntil))
        )
          return;
      }
      const wake = asleep ? null : (yield* projections.getThread(threadId)).lastSnoozeWakeAt;
      if (asleep || (wake && completed && DateTime.isLessThanOrEqualTo(completed, wake))) {
        const [last] = yield* sql<{
          command_id: string | null;
          occurred_at: string;
          event_type: string;
        }>`
          SELECT command_id, occurred_at, event_type FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${threadId}
            AND event_type IN ('thread.snoozed', 'thread.unsnoozed')
          ORDER BY sequence DESC LIMIT 1`.pipe(readOnly);
        const stamp = asleep ? shell.snoozedAt : wake;
        if (
          !stamp ||
          !last?.command_id?.startsWith(prefix) ||
          last.event_type !== (asleep ? "thread.snoozed" : "thread.unsnoozed") ||
          last.occurred_at !== DateTime.formatIso(stamp)
        ) {
          managed.delete(threadId);
          return;
        }
      }
      if (!eligible) {
        yield* dispatch({
          type: "thread.unsnooze",
          reason: "user",
          commandId: CommandId.make(prefix + SecureRandom.uuidV4Unsafe()),
          threadId,
        });
        managed.delete(threadId);
        return;
      }
      yield* dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(prefix + SecureRandom.uuidV4Unsafe()),
        threadId,
        snoozedUntil: due,
      });
      managed.add(threadId);
    });
    return scheduler.register(
      "automation-snooze",
      Effect.gen(function* () {
        if (!restored) {
          const rows = yield* sql<{
            thread_id: ThreadId;
          }>`
            SELECT DISTINCT stream_id AS thread_id FROM orchestration_events
            WHERE command_id GLOB ${prefix + "*"} AND application_event_version = 2
              AND aggregate_kind = 'thread' AND event_type = 'thread.snoozed'`.pipe(readOnly);
          for (const row of rows) managed.add(row.thread_id);
          restored = true;
        }
        const bound = yield* sql<{
          thread_id: ThreadId;
        }>`
          SELECT DISTINCT thread_id FROM scheduled_tasks
          WHERE enabled = 1 AND next_run_at IS NOT NULL
            AND thread_id IS NOT NULL AND thread_mode != 'new_thread'`.pipe(readOnly);
        for (const threadId of new Set([...managed, ...bound.map((row) => row.thread_id)])) {
          yield* withLock(threadId, reconcile(threadId)).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Automation snooze failed", { threadId, cause }),
            ),
          );
        }
      }),
    );
  };
});
