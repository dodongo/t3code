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
import { DelegatedTaskTime, getActiveTaskTime } from "./delegatedTaskTime.ts";

const messagePrefix = "message:delegated-task-time-limit:";

export const isTimeLimitMessage = (messageId: MessageId): boolean =>
  messageId.startsWith(messagePrefix);

export const timeLimitNotice = (minutes: number, { timeLimit }: DelegationSettings): string => {
  if (timeLimit?.firstMessageText !== undefined) {
    return timeLimit.firstMessageText.replaceAll("{minutes}", String(minutes));
  }
  return `Time limit: you have ${minutes} minutes for this task. Plan to return your result before it runs out.`;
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
  const { subscribeChanges } = yield* ServerSettingsService;

  yield* forkParked(
    Effect.scoped(
      Effect.gen(function* () {
        const timers = yield* FiberMap.make<ThreadId>();
        const updates = yield* Queue.unbounded<ThreadId>();
        const reactions = yield* KeyedLock.makeRunner<ThreadId>();
        const tracked = new Map<ThreadId, { taskId: NodeId; stopped: Set<RunId> }>();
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
          const timing = yield* getActiveTaskTime(threadId);
          if (timing?.readLimitSeconds == null) {
            tracked.delete(threadId);
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          const { child, task, startedAt, readLimitSeconds } = timing;
          const deadline = startedAt + (yield* readLimitSeconds) * 1_000;
          const previous = tracked.get(threadId);
          const state =
            previous?.taskId === task.id
              ? previous
              : { taskId: task.id, stopped: new Set<RunId>() };
          tracked.set(threadId, state);
          if (task.status === "waiting") {
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          if ((yield* Clock.currentTimeMillis) >= deadline) {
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
            if (target === undefined || state.stopped.has(target.id)) {
              yield* FiberMap.remove(timers, threadId);
              return;
            }
            const runId = target.id;
            const stopped = yield* taskTime.withDeadlineDecision(
              task.id,
              Effect.gen(function* () {
                const extendedDeadline = startedAt + (yield* readLimitSeconds) * 1_000;
                if ((yield* Clock.currentTimeMillis) < extendedDeadline) return false;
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
            yield* FiberMap.remove(timers, threadId);
          } else {
            const remainingMs = deadline - (yield* Clock.currentTimeMillis);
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
