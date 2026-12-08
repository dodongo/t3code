import {
  CommandId,
  MessageId,
  type DelegationSettings,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { delegatedTaskRuns } from "../orchestration-v2/RestartBackgroundNote.ts";
import { DelegatedTaskTime } from "./delegatedTaskTime.ts";

const messagePrefix = "message:delegated-task-time-limit:";

export const isTimeLimitMessage = (messageId: MessageId): boolean =>
  messageId.startsWith(messagePrefix);

const defaultReminders = [
  {
    percent: 75,
    text: "You have used 75% of your time limit. Wrap up and return your result before time runs out.",
  },
  {
    percent: 90,
    text: "You have used 90% of your time limit. Return your best result now, and list the work still left so it can be scheduled.",
  },
] as const;

export const timeLimitNotice = (minutes: number, { timeLimit }: DelegationSettings): string => {
  if (timeLimit?.firstMessageText !== undefined) {
    return timeLimit.firstMessageText.replaceAll("{minutes}", String(minutes));
  }
  const percents = (timeLimit?.reminders ?? defaultReminders).map(({ percent }) => `${percent}%`);
  const schedule =
    percents.length === 0
      ? ""
      : `, with ${percents.length === 1 ? "a reminder" : "reminders"} at ${new Intl.ListFormat("en").format(percents)}`;
  return `Time limit: you have ${minutes} minutes for this task${schedule}. Plan to return your result before it runs out.`;
};

export const addedTimeNotice = (
  minutes: number,
  addedMinutes: number,
  { timeLimit }: DelegationSettings,
): string =>
  (
    timeLimit?.addedTimeText ??
    "Your time limit for this task is now {minutes} minutes, {addedMinutes} more than before."
  )
    .replaceAll("{minutes}", String(minutes))
    .replaceAll("{addedMinutes}", String(addedMinutes));

/** Steers a time-limit message into a delegated child's running turn; false when it cannot be steered. */
export const steerDelegatedChild = Effect.fn("DelegatedTaskTimeLimitReactor.steerDelegatedChild")(
  function* (threadId: ThreadId, key: string, text: string) {
    const engine = yield* OrchestratorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const { run, providerTurn, providerThread } =
      yield* projections.getRunningTurnContext(threadId);
    const session =
      run !== undefined && providerTurn !== undefined && providerThread?.providerSessionId != null
        ? yield* sessions.get(providerThread.providerSessionId)
        : Option.none();
    if (
      run === undefined ||
      Option.isNone(session) ||
      !session.value.providerSession.capabilities.turns.supportsActiveSteering
    )
      return false;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-time-limit:${key}`),
      messageId: MessageId.make(`${messagePrefix}${key}`),
      threadId,
      text,
      attachments: [],
      dispatchMode: { type: "steer_active", targetRunId: run.id },
      createdBy: "agent",
      creationSource: "server",
    });
    return true;
  },
);

export const start = Effect.fn("DelegatedTaskTimeLimitReactor.start")(function* () {
  const engine = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const taskTime = yield* DelegatedTaskTime;
  const { getSettings, subscribeChanges } = yield* ServerSettingsService;

  yield* forkParked(
    Effect.scoped(
      Effect.gen(function* () {
        const timers = yield* FiberMap.make<ThreadId>();
        const updates = yield* Queue.unbounded<ThreadId>();
        const reactions = yield* KeyedLock.makeRunner<ThreadId>();
        const tracked = new Map<
          ThreadId,
          { taskId: NodeId; limit: number; handledPercent: number; stopped: Set<RunId> }
        >();
        const logFailure = (cause: unknown) =>
          Effect.logWarning("Delegated task time limit reaction failed", { cause });

        yield* engine.streamDomainEvents.pipe(
          Stream.runForEach((event) => {
            if (
              event.type === "subagent.updated" &&
              event.payload.origin === "app_owned" &&
              event.payload.childThreadId !== null
            ) {
              return Queue.offer(updates, event.payload.childThreadId);
            }
            if (
              (event.type === "run.updated" || event.type === "run.created") &&
              (event.payload.delegatedTaskId !== undefined || tracked.has(event.threadId))
            ) {
              return Queue.offer(updates, event.threadId);
            }
            return Effect.void;
          }),
          Effect.catchCause(logFailure),
          Effect.forkScoped({ startImmediately: true }),
        );

        const enqueueActiveTasks = projections.listActiveSubagentThreadIds().pipe(
          Effect.flatMap((ids) => Queue.offerAll(updates, ids)),
          Effect.catchCause(logFailure),
        );
        yield* (yield* subscribeChanges).pipe(
          Stream.runForEach(() => enqueueActiveTasks),
          Effect.catchCause(logFailure),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* enqueueActiveTasks;
        yield* taskTime.changes.pipe(
          Stream.runForEach((taskId) =>
            Queue.offerAll(
              updates,
              [...tracked].flatMap(([threadId, state]) =>
                state.taskId === taskId ? [threadId] : [],
              ),
            ),
          ),
          Effect.catchCause(logFailure),
          Effect.forkScoped({ startImmediately: true }),
        );

        const refresh = Effect.fnUntraced(function* (threadId: ThreadId) {
          const child = yield* projections.getThread(threadId);
          const parentId = child.lineage.parentThreadId;
          const profile = child.delegationProfile;
          const { delegation } = yield* getSettings;
          const profileLimit =
            profile === undefined ? undefined : delegation.profiles[profile]?.timeLimitMinutes;
          const task =
            parentId === null ||
            profileLimit === undefined ||
            child.archivedAt !== null ||
            child.deletedAt !== null
              ? undefined
              : (yield* projections.getThreadRecords(parentId, ["subagents"])).subagents.find(
                  (task) =>
                    task.childThreadId === threadId &&
                    task.origin === "app_owned" &&
                    (task.status === "running" ||
                      task.status === "waiting" ||
                      task.status === "pending"),
                );
          if (task?.startedAt == null || profileLimit === undefined) {
            tracked.delete(threadId);
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          const added = yield* taskTime.addedMinutes(task.id);
          const limit = profileLimit + added;
          const previous = tracked.get(threadId);
          const startedAt = DateTime.toEpochMillis(task.startedAt);
          const atPercent = (percent: number) => startedAt + limit * percent * 600;
          const deadline = atPercent(100);
          const reminders = delegation.timeLimit?.reminders ?? defaultReminders;
          const now = yield* Clock.currentTimeMillis;
          const sameTask = previous?.taskId === task.id;
          const state =
            sameTask && previous.limit === limit
              ? previous
              : {
                  taskId: task.id,
                  limit,
                  // Reminders the new limit already passed were sent under the old one.
                  handledPercent: sameTask
                    ? (reminders.findLast(({ percent }) => now >= atPercent(percent))?.percent ?? 0)
                    : 0,
                  stopped: sameTask ? previous.stopped : new Set<RunId>(),
                };
          tracked.set(threadId, state);
          if (task.status === "waiting") {
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          const expired = now >= deadline;
          const reminder = reminders.findLast(
            ({ percent }) => percent > state.handledPercent && now >= atPercent(percent),
          );
          if (expired || reminder !== undefined) {
            const { run } = yield* projections.getRunningTurnContext(threadId);
            let target = run?.delegatedTaskId === task.id ? run : undefined;
            if (target === undefined) {
              const { runs, messages, contextTransfers } = yield* projections.getThreadRecords(
                threadId,
                ["runs", "messages", "contextTransfers"],
                { messageRoles: ["user"], delegatedTaskMessagesOnly: true },
              );
              const initialRunId =
                child.forkedFrom?.type === "node" && child.forkedFrom.nodeId === task.id
                  ? contextTransfers.find(
                      (transfer) =>
                        transfer.type === "subagent_spawn" && transfer.targetRunId !== null,
                    )?.targetRunId
                  : undefined;
              const owned = delegatedTaskRuns(
                {
                  messages,
                  runs: runs.map((candidate) =>
                    candidate.id === initialRunId
                      ? { ...candidate, delegatedTaskId: task.id }
                      : candidate,
                  ),
                },
                task.id,
              );
              if (
                run === undefined
                  ? owned.some((candidate) => candidate.status === "waiting")
                  : !owned.some((candidate) => candidate.id === run.id)
              ) {
                yield* FiberMap.remove(timers, threadId);
                return;
              }
              target =
                run ??
                owned.find((candidate) =>
                  ["preparing", "starting", "running"].includes(candidate.status),
                );
            }
            if (expired) {
              if (target === undefined || state.stopped.has(target.id)) {
                yield* FiberMap.remove(timers, threadId);
                return;
              }
              const runId = target.id;
              const stopped = yield* taskTime.withDeadlineDecision(
                task.id,
                Effect.gen(function* () {
                  const extended = profileLimit + (yield* taskTime.addedMinutes(task.id));
                  if ((yield* Clock.currentTimeMillis) < startedAt + extended * 60_000)
                    return false;
                  state.stopped.add(runId);
                  yield* engine
                    .dispatch({
                      type: "run.interrupt",
                      commandId: CommandId.make(
                        `server:delegated-task-time-limit:${task.id}:100:${runId}`,
                      ),
                      threadId,
                      runId,
                      reason: "time limit",
                    })
                    .pipe(
                      Effect.catch((cause) =>
                        Effect.logWarning("Delegated task time limit did not stop the run", {
                          threadId,
                          taskId: task.id,
                          cause,
                        }),
                      ),
                    );
                  return true;
                }),
              );
              if (!stopped) {
                yield* Queue.offer(updates, threadId);
                return;
              }
              state.handledPercent = 100;
            } else if (reminder !== undefined) {
              const steered = yield* steerDelegatedChild(
                threadId,
                `${task.id}:${added > 0 ? `${limit}:` : ""}${reminder.percent}`,
                reminder.text,
              ).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Delegated task time reminder was not delivered", {
                    threadId,
                    taskId: task.id,
                    cause,
                  }).pipe(Effect.as(true)),
                ),
              );
              if (!steered) {
                yield* Effect.logWarning(
                  "Delegated task time reminder was not delivered: the child's turn cannot be steered",
                  { threadId, taskId: task.id },
                );
              }
              state.handledPercent = reminder.percent;
            }
          }
          if (state.handledPercent === 100) {
            yield* FiberMap.remove(timers, threadId);
          } else {
            const next = reminders.find(({ percent }) => percent > state.handledPercent);
            const remainingMs = atPercent(next?.percent ?? 100) - (yield* Clock.currentTimeMillis);
            yield* FiberMap.run(
              timers,
              threadId,
              Effect.sleep(Math.max(0, remainingMs)).pipe(
                Effect.andThen(Queue.offer(updates, threadId)),
              ),
            );
          }
        });

        while (true) {
          const threadId = yield* Queue.take(updates);
          yield* reactions.run(threadId, refresh(threadId).pipe(Effect.catch(logFailure)));
        }
      }),
    ),
  );
});
