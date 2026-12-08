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

export const start = Effect.fn("DelegatedTaskTimeLimitReactor.start")(function* () {
  const engine = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const sessions = yield* ProviderSessionManagerV2;
  const { getSettings, subscribeChanges } = yield* ServerSettingsService;

  yield* forkParked(
    Effect.scoped(
      Effect.gen(function* () {
        const timers = yield* FiberMap.make<ThreadId>();
        const updates = yield* Queue.unbounded<ThreadId>();
        const reactions = yield* KeyedLock.makeRunner<ThreadId>();
        const tracked = new Map<
          ThreadId,
          { taskId: NodeId; handledPercent: number; stopped: Set<RunId> }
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

        const refresh = Effect.fnUntraced(function* (threadId: ThreadId) {
          const child = yield* projections.getThread(threadId);
          const parentId = child.lineage.parentThreadId;
          const profile = child.delegationProfile;
          const { delegation } = yield* getSettings;
          const limit =
            profile === undefined ? undefined : delegation.profiles[profile]?.timeLimitMinutes;
          const task =
            parentId === null ||
            limit === undefined ||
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
          if (task?.startedAt == null || limit === undefined) {
            tracked.delete(threadId);
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          const previous = tracked.get(threadId);
          const state =
            previous?.taskId === task.id
              ? previous
              : { taskId: task.id, handledPercent: 0, stopped: new Set<RunId>() };
          tracked.set(threadId, state);
          if (task.status === "waiting") {
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          const startedAt = DateTime.toEpochMillis(task.startedAt);
          const atPercent = (percent: number) => startedAt + limit * percent * 600;
          const deadline = atPercent(100);
          const reminders = delegation.timeLimit?.reminders ?? defaultReminders;
          const now = yield* Clock.currentTimeMillis;
          const expired = now >= deadline;
          const reminder = reminders.findLast(
            ({ percent }) => percent > state.handledPercent && now >= atPercent(percent),
          );
          if (expired || reminder !== undefined) {
            const { run, providerTurn, providerThread } =
              yield* projections.getRunningTurnContext(threadId);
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
              state.stopped.add(target.id);
              yield* engine
                .dispatch({
                  type: "run.interrupt",
                  commandId: CommandId.make(
                    `server:delegated-task-time-limit:${task.id}:100:${target.id}`,
                  ),
                  threadId,
                  runId: target.id,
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
              state.handledPercent = 100;
            } else if (reminder !== undefined) {
              const session =
                run !== undefined &&
                providerTurn !== undefined &&
                providerThread?.providerSessionId != null
                  ? yield* sessions.get(providerThread.providerSessionId)
                  : Option.none();
              if (
                run !== undefined &&
                Option.isSome(session) &&
                session.value.providerSession.capabilities.turns.supportsActiveSteering
              ) {
                const key = `${task.id}:${reminder.percent}`;
                yield* engine
                  .dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make(`server:delegated-task-time-limit:${key}`),
                    messageId: MessageId.make(`${messagePrefix}${key}`),
                    threadId,
                    text: reminder.text,
                    attachments: [],
                    dispatchMode: { type: "steer_active", targetRunId: run.id },
                    createdBy: "agent",
                    creationSource: "server",
                  })
                  .pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("Delegated task time reminder was not delivered", {
                        threadId,
                        taskId: task.id,
                        cause,
                      }),
                    ),
                  );
              } else {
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
