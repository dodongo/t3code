import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import type { OrchestratorV2Error, OrchestratorV2Shape } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2Shape } from "../orchestration-v2/ProjectionStore.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import { Scheduler } from "../scheduling/Scheduler.ts";

type Snooze = Extract<OrchestrationV2Command, { type: "thread.snooze" | "thread.unsnooze" }>;
const prefix = "automation-snooze:";

type Binding = { thread_id: ThreadId; project_id: string; due: string; blocked: number | null };

export const makeAutomationSnooze = Effect.gen(function* () {
  const scheduler = yield* Scheduler;
  const sql = yield* SqlClient.SqlClient;
  const schedules = DueHint.make();
  const start = Effect.fnUntraced(function* (
    events: OrchestratorV2Shape["streamDomainEvents"],
    projections: Pick<ProjectionStoreV2Shape, "getThreadShell" | "getThread">,
    dispatchChecked: <E>(
      threadId: ThreadId,
      check: Effect.Effect<Snooze | undefined, E>,
    ) => Effect.Effect<void, E | OrchestratorV2Error>,
  ) {
    const bindings = new Map<ThreadId, Binding>();
    const dirty = new Set<ThreadId>();
    let restored = false;
    yield* events.pipe(
      Stream.runForEach(({ threadId }) =>
        Effect.sync(() => {
          if (bindings.has(threadId)) dirty.add(threadId);
        }),
      ),
      Effect.catch((cause) => Effect.logError("Automation snooze event stream failed", { cause })),
      Effect.forkScoped({ startImmediately: true }),
    );
    const decide = Effect.fnUntraced(function* (threadId: ThreadId) {
      const shell = yield* projections.getThreadShell(threadId);
      if (!shell || shell.deletedAt || shell.archivedAt) return undefined;
      const now = yield* DateTime.now;
      const asleep = shell.snoozedUntil != null && DateTime.isGreaterThan(shell.snoozedUntil, now);
      const task = bindings.get(threadId);
      const completed = shell.latestRunCompletedAt;
      const due = task?.due;
      const eligible =
        due &&
        task.project_id === shell.projectId &&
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
        if (eligible && DateTime.formatIso(shell.snoozedUntil) === due) return undefined;
      } else {
        if (
          !eligible ||
          (shell.snoozedUntil && DateTime.isLessThanOrEqualTo(completed, shell.snoozedUntil))
        )
          return undefined;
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
          return undefined;
        }
      }
      const commandId = CommandId.make(prefix + SecureRandom.uuidV4Unsafe());
      return (
        eligible
          ? { type: "thread.snooze", commandId, threadId, snoozedUntil: due }
          : { type: "thread.unsnooze", commandId, threadId, reason: "user" }
      ) satisfies Snooze;
    });
    yield* scheduler.register(
      "automation-snooze",
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const nowMs = DateTime.toEpochMillis(now);
        const version = yield* schedules.version;
        if (!restored) {
          const rows = yield* sql<{ thread_id: ThreadId }>`
            SELECT DISTINCT stream_id AS thread_id FROM orchestration_events INDEXED BY idx_orch_events_command_id
            JOIN orchestration_v2_projection_threads t ON t.thread_id = stream_id
            WHERE command_id IS NOT NULL AND command_id GLOB ${prefix + "*"} AND application_event_version = 2
              AND aggregate_kind = 'thread' AND event_type = 'thread.snoozed'
              AND t.deleted_at IS NULL AND t.archived_at IS NULL
              AND json_extract(t.payload_json, '$.snoozedUntil') > ${DateTime.formatIso(now)}`.pipe(
            readOnly,
          );
          for (const row of rows) dirty.add(row.thread_id);
        }
        if (!restored || !(yield* schedules.isIdle(nowMs))) {
          const rows = yield* sql<Binding>`
            SELECT s.thread_id, s.project_id, MIN(next_run_at) AS due,
              MAX(last_run_status IN ('running', 'failed') OR last_run_queued = 1) AS blocked
            FROM scheduled_tasks s JOIN orchestration_v2_projection_threads t
              ON t.thread_id = s.thread_id AND t.project_id = s.project_id
            WHERE enabled = 1 AND next_run_at IS NOT NULL AND thread_mode != 'new_thread'
            GROUP BY s.thread_id`.pipe(readOnly);
          for (const id of bindings.keys()) dirty.add(id);
          bindings.clear();
          let deadline = Infinity;
          for (const task of rows) {
            bindings.set(task.thread_id, task);
            dirty.add(task.thread_id);
            const due = Date.parse(task.due);
            if (due > nowMs) deadline = Math.min(deadline, due);
          }
          restored = true;
          yield* schedules.record(version, deadline, nowMs);
        }
        const pending = [...dirty];
        dirty.clear();
        yield* Effect.forEach(
          pending,
          (threadId) =>
            Effect.gen(function* () {
              if (!(yield* decide(threadId))) return;
              yield* dispatchChecked(
                threadId,
                Effect.gen(function* () {
                  const command = yield* decide(threadId);
                  if (version === (yield* schedules.version)) return command;
                  dirty.add(threadId);
                  return undefined;
                }),
              );
            }).pipe(
              Effect.catch((cause) => {
                dirty.add(threadId);
                return Effect.logWarning("Automation snooze failed", { threadId, cause });
              }),
            ),
          { concurrency: 4, discard: true },
        );
      }),
    );
  });
  return { start, schedulesChanged: schedules.invalidate };
});
