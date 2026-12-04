import { CommandId, MessageId, type NodeId, type ThreadId } from "@t3tools/contracts";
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

const texts = {
  75: "You have used 75% of your time limit. Wrap up and return your result before time runs out.",
  100: "Time limit reached. Stop now: commit any finished work and report done, remaining and blockers in at most 80 words.",
};

export const start = Effect.fn("DelegatedTaskTimeLimitReactor.start")(function* () {
  const engine = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const sessions = yield* ProviderSessionManagerV2;
  const { getSettings } = yield* ServerSettingsService;

  yield* forkParked(
    Effect.scoped(
      Effect.gen(function* () {
        const timers = yield* FiberMap.make<ThreadId>();
        const updates = yield* Queue.unbounded<ThreadId>();
        const reactions = yield* KeyedLock.makeRunner<ThreadId>();
        const tracked = new Map<ThreadId, { taskId: NodeId; stage: 0 | 75 | 100 }>();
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
              event.type === "run.updated" &&
              (event.payload.delegatedTaskId !== undefined || tracked.has(event.threadId))
            ) {
              return Queue.offer(updates, event.threadId);
            }
            return Effect.void;
          }),
          Effect.catchCause(logFailure),
          Effect.forkScoped({ startImmediately: true }),
        );

        yield* projections.listActiveSubagentThreadIds().pipe(
          Effect.flatMap((ids) => Queue.offerAll(updates, ids)),
          Effect.catchCause(logFailure),
        );

        const refresh = Effect.fnUntraced(function* (threadId: ThreadId) {
          const child = yield* projections.getThread(threadId);
          const parentId = child.lineage.parentThreadId;
          const profile = child.delegationProfile;
          const limit =
            profile === undefined
              ? undefined
              : (yield* getSettings).delegation.profiles[profile]?.timeLimitMinutes;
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
            previous?.taskId === task.id ? previous : { taskId: task.id, stage: 0 as const };
          tracked.set(threadId, state);
          if (task.status === "waiting" || state.stage === 100) {
            yield* FiberMap.remove(timers, threadId);
            return;
          }
          const deadline = DateTime.toEpochMillis(task.startedAt) + limit * 60_000;
          const warning = deadline - limit * 15_000;
          const now = yield* Clock.currentTimeMillis;
          const stage = now >= deadline ? 100 : now >= warning ? 75 : 0;
          if (stage > state.stage && stage !== 0) {
            const { run, providerTurn, providerThread } =
              yield* projections.getRunningTurnContext(threadId);
            if (run?.delegatedTaskId !== task.id) {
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
            }
            if (
              run !== undefined &&
              providerTurn !== undefined &&
              providerThread?.providerSessionId != null
            ) {
              const session = yield* sessions.get(providerThread.providerSessionId);
              if (
                Option.isSome(session) &&
                session.value.providerSession.capabilities.turns.supportsActiveSteering
              ) {
                const key = `${task.id}:${stage}`;
                yield* engine
                  .dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make(`server:delegated-task-time-limit:${key}`),
                    messageId: MessageId.make(`${messagePrefix}${key}`),
                    threadId,
                    text: texts[stage],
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
                        stage,
                        cause,
                      }),
                    ),
                  );
              }
            }
            state.stage = stage;
          }
          if (state.stage === 100) {
            yield* FiberMap.remove(timers, threadId);
          } else {
            yield* FiberMap.run(
              timers,
              threadId,
              Effect.sleep(
                Math.max(
                  0,
                  (state.stage === 0 ? warning : deadline) - (yield* Clock.currentTimeMillis),
                ),
              ).pipe(Effect.andThen(Queue.offer(updates, threadId))),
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
