import {
  CommandId,
  type DelegationSettings,
  type NodeId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { delegatedTaskRuns } from "../orchestration-v2/RestartBackgroundNote.ts";
import { getActiveTaskTime } from "./delegatedTaskTime.ts";

export const timeLimitNotice = (seconds: number, { timeLimit }: DelegationSettings) => {
  if (timeLimit?.firstMessageText !== undefined) {
    return timeLimit.firstMessageText
      .replaceAll("{seconds}", String(seconds))
      .replaceAll("{minutes}", String(seconds / 60));
  }
  const duration = seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`;
  return `Time limit: you have ${duration} for this task. Plan to return your result before it runs out.`;
};

export const start = Effect.fn("DelegatedTaskTimeLimitReactor.start")(function* () {
  const engine = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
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
              event.type === "turn-item.updated" &&
              event.payload.type === "user_message" &&
              event.payload.senderThreadId !== undefined &&
              event.payload.startedAt !== null
            ) {
              return Queue.offer(updates, event.threadId);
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
          const timing = yield* getActiveTaskTime(threadId);
          if (timing?.limitSeconds == null) {
            tracked.delete(threadId);
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          const { child, task, startedAt, limitSeconds } = timing;
          const deadline = startedAt + limitSeconds * 1_000;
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
