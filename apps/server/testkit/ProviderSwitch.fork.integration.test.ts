import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
  ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "./fixtures/shared.ts";

import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import { PreviewAgentActivity } from "../src/preview/PreviewAgentActivity.ts";
import { ForkHooks } from "../src/fork/ForkHooks.ts";
import { codexHistoryRejection } from "../src/fork/codexHistoryRejection.ts";
import * as Sqlite from "../src/persistence/Sqlite.ts";
import { layerNoRepositoryGit } from "./NoRepositoryGit.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";

const projectId = ProjectId.make("project:provider-switch");
const threadId = ThreadId.make("thread:provider-switch");

const GROK_DRIVER = ProviderDriverKind.make("acp");

interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nativeThreadId?: string | null;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
}

function unimplemented(driver: ProviderDriverKind, detail: string) {
  return Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
}

function makeTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly modelSelection: ModelSelection;
  readonly responseByRunOrdinal: Readonly<Record<number, string>>;
  readonly responseByThreadId?: Readonly<Record<string, Readonly<Record<number, string>>>>;
  readonly beforeInjection?: Effect.Effect<void>;
  readonly rejectHistory?: ProviderAdapter.HistoryRejection;
  readonly repeatRejection?: boolean;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly injectedHistory?: Ref.Ref<ReadonlyArray<unknown>>;
  readonly failStartOnce?: Ref.Ref<boolean>;
  /** Like an ACP agent restarted under a loaded thread whose native session is gone. */
  readonly loseNativeSessionOnce?: Ref.Ref<boolean>;
  readonly lostNativeSessionCause?: unknown;
  readonly refuseStarts?: Ref.Ref<number>;
  readonly refusalCause?: unknown;
  readonly failInjectionOnce?: Ref.Ref<boolean>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly activeWriter?: Ref.Ref<boolean>;
  readonly failResume?: boolean;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  /** Like a replacement runtime whose initialize timed out. */
  readonly failForcedNativeThreadOnce?: Ref.Ref<boolean>;
  readonly initialContextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly getModelContextWindow?: (selection: ModelSelection) => number | undefined;
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterSessionRuntime["canReuseContextUsage"];
  readonly tokenUsageByRunOrdinal?: Readonly<
    Record<number, Omit<OrchestrationV2ProviderTurnTokenUsage, "updatedAt">>
  >;
  readonly failure?: ReturnType<typeof makeProviderFailure>;
  readonly rejectedNativeThreads?: Ref.Ref<ReadonlySet<string>>;
  readonly failedRunOrdinals?: ReadonlySet<number>;
  readonly promptDroppedRunOrdinals?: ReadonlySet<number>;
  readonly nativeTurnKept?: (nativeTurnId: string) => boolean;
  readonly brokenRunOrdinals?: ReadonlySet<number>;
  readonly interruptedRunOrdinals?: ReadonlySet<number>;
  readonly cancelledRunOrdinals?: ReadonlySet<number>;
  readonly holdRunOrdinal?: number;
  readonly pendingBackgroundWork?: Ref.Ref<boolean>;
  readonly subagentOnlyBackgroundWork?: boolean;
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly releaseFirstTurn?: Deferred.Deferred<void>;
  readonly failOpenSession?: boolean;
  readonly holdOpenSession?: Deferred.Deferred<void>;
  /** A tool call the held turn reports running before it holds. */
  readonly heldRunningToolCall?: {
    readonly id: TurnItemId;
    readonly toolName: string;
  };
  readonly backgroundTasksEndWithProcess?: true;
  readonly backgroundWork?: Ref.Ref<boolean>;
  readonly closedSessions?: Ref.Ref<ReadonlyArray<string>>;
  readonly sessionClosed?: Deferred.Deferred<void>;
  /** Like ACP: opening resumes the initial native id, and forcing a new thread restarts the runtime. */
  readonly runtimeStarts?: Ref.Ref<ReadonlyArray<string>>;
  // ACP cannot truncate, so its rollback answers with a fresh, empty native session.
  // Claude answers a rewind to the start of a thread with a new provider thread on an empty session.
  readonly rollbackTargets?: Array<ProviderAdapter.ProviderAdapterRollbackTarget>;
  readonly rollback?: "truncates" | "replaces_native_thread" | "replaces_provider_thread";
  readonly beforeForcedNativeThread?: Effect.Effect<void>;
  readonly unloadThread?: ProviderAdapter.ProviderAdapterSessionRuntime["unloadThread"];
}): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.failOpenSession)
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: input.driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "Provider unavailable",
            requiresSignIn: true,
          });
        if (input.holdOpenSession !== undefined) yield* Deferred.await(input.holdOpenSession);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        if (input.runtimeStarts !== undefined) {
          yield* Ref.update(input.runtimeStarts, (starts) => [
            ...starts,
            sessionInput.initialNativeThreadId ?? "new",
          ]);
        }
        if (input.sessionClosed !== undefined) {
          const closed = input.sessionClosed;
          yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
        }
        if (input.closedSessions !== undefined) {
          const closedSessions = input.closedSessions;
          yield* Effect.addFinalizer(() =>
            Ref.update(closedSessions, (ids) => [...ids, sessionInput.providerSessionId]),
          );
        }
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ...(input.unloadThread === undefined ? {} : { unloadThread: input.unloadThread }),
          ...(input.backgroundTasksEndWithProcess === undefined
            ? {}
            : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
          ...(input.pendingBackgroundWork === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: (_thread, options) =>
                  input.subagentOnlyBackgroundWork && options?.includeSubagents !== true
                    ? Effect.succeed(false)
                    : Ref.get(input.pendingBackgroundWork!),
              }),
          ...(input.getModelContextWindow === undefined
            ? {}
            : { getModelContextWindow: input.getModelContextWindow }),
          ...(input.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: input.canReuseContextUsage }),
          ...(input.nativeTurnKept === undefined
            ? {}
            : {
                nativeTurnKept: ({ nativeTurnId }) =>
                  Effect.succeed(input.nativeTurnKept!(nativeTurnId)),
              }),
          ...(input.backgroundWork === undefined
            ? {}
            : {
                // Like Claude: native subagents are visible only to the session-wide
                // probe, never to the per-thread roster probe.
                hasPendingBackgroundWork: Ref.get(input.backgroundWork),
                hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
              }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (threadInput.forceNewNativeThread && input.runtimeStarts !== undefined) {
                yield* Ref.update(input.runtimeStarts, (starts) => [...starts, "replacement"]);
              }
              if (threadInput.forceNewNativeThread && input.beforeForcedNativeThread !== undefined)
                yield* input.beforeForcedNativeThread;
              if (
                threadInput.forceNewNativeThread &&
                input.failForcedNativeThreadOnce !== undefined &&
                (yield* Ref.getAndSet(input.failForcedNativeThreadOnce, false))
              )
                return yield* unimplemented(input.driver, "initialize timed out");
              const createdAt = yield* DateTime.now;
              const generation =
                input.nativeThreadGeneration === undefined
                  ? ""
                  : `:${yield* Ref.getAndUpdate(input.nativeThreadGeneration, (value) => value + 1)}`;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}${generation}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: input.initialContextUsage ?? null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) =>
            Effect.gen(function* () {
              if (input.activeWriter && (yield* Ref.get(input.activeWriter)))
                return yield* new ProviderAdapter.ProviderAdapterThreadInUseError({
                  driver: input.driver,
                  providerThreadId: providerThread.id,
                  detail: "This conversation is open in another Codex client.",
                  cause: new Error("Native conversation already has a writer"),
                });
              if (
                (input.brokenRunOrdinals !== undefined && providerThread.status === "error") ||
                input.failResume ||
                (input.failResumeOnce !== undefined &&
                  (yield* Ref.getAndSet(input.failResumeOnce, false)))
              )
                return yield* unimplemented(input.driver, "simulated native resume failure");
              return providerThread;
            }),
          ...(input.injectedHistory === undefined
            ? {}
            : {
                injectHistory: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                  Ref.update(input.injectedHistory!, (current) => [
                    ...current,
                    ...historyResponseItems(history.messages, history.context),
                  ]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (input.beforeInjection) yield* input.beforeInjection;
                        if (
                          input.failInjectionOnce !== undefined &&
                          (yield* Ref.getAndSet(input.failInjectionOnce, false))
                        )
                          return yield* unimplemented(
                            input.driver,
                            "lost injection acknowledgement",
                          );
                        return true;
                      }),
                    ),
                  ),
              }),
          compactThread: (turnInput) => runtime.startTurn(turnInput),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (
                input.failStartOnce !== undefined &&
                (yield* Ref.getAndSet(input.failStartOnce, false))
              )
                return yield* unimplemented(input.driver, "turn start failed after injection");
              if (
                input.loseNativeSessionOnce !== undefined &&
                (yield* Ref.getAndSet(input.loseNativeSessionOnce, false))
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.lostNativeSessionCause ??
                    EffectAcpErrors.AcpRequestError.fromProtocolError(
                      {
                        code: -32603,
                        message: `Session not found: ${turnInput.providerThread.nativeThreadRef?.nativeId}`,
                      },
                      { method: "session/load" },
                    ),
                });
              if (
                input.refuseStarts !== undefined &&
                (yield* Ref.getAndUpdate(input.refuseStarts, (left) => Math.max(0, left - 1))) > 0
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.refusalCause ??
                    new ClaudeBackgroundWorkBlocksQueryReplacementError({ change: "model" }),
                });
              yield* Effect.yieldNow;
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                  modelSelection: turnInput.modelSelection,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                  ...(turnInput.nativeThreadHasTurns === undefined
                    ? {}
                    : { nativeThreadHasTurns: turnInput.nativeThreadHasTurns }),
                },
              ]);
              const historyRejection =
                turnInput.runOrdinal === 2 &&
                (input.repeatRejection || (yield* Ref.get(input.capturedTurns)).length === 2)
                  ? input.rejectHistory
                  : undefined;
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:${turnInput.providerTurnOrdinal}`,
              );
              if (
                turnInput.runOrdinal === (input.holdRunOrdinal ?? 1) &&
                input.holdFirstTurn !== undefined
              ) {
                if (input.heldRunningToolCall !== undefined) {
                  const startedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "provider_turn.updated",
                    driver: input.driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turnInput.providerThread.id,
                      nodeId: turnInput.rootNodeId,
                      runAttemptId: turnInput.attemptId,
                      nativeTurnRef: null,
                      ordinal: turnInput.runOrdinal,
                      status: "running",
                      startedAt,
                      completedAt: null,
                    },
                  });
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver: input.driver,
                    turnItem: {
                      startedAt: startedAt,
                      completedAt: null,
                      updatedAt: startedAt,
                      id: input.heldRunningToolCall.id,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      nodeId: turnInput.rootNodeId,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: turnInput.runOrdinal * 100 + 1,
                      status: "running",
                      title: null,
                      type: "dynamic_tool",
                      toolName: input.heldRunningToolCall.toolName,
                      input: {},
                    },
                  });
                }
                yield* Deferred.succeed(input.holdFirstTurn, undefined);
                if (input.releaseFirstTurn === undefined) return;
                yield* Deferred.await(input.releaseFirstTurn);
              }
              const eventTime = yield* DateTime.now;
              const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? "";
              if (
                input.rejectedNativeThreads &&
                input.failedRunOrdinals?.has(turnInput.runOrdinal)
              ) {
                yield* Ref.update(
                  input.rejectedNativeThreads,
                  (ids) => new Set([...ids, nativeThreadId]),
                );
              }
              const rejectedHistory =
                input.rejectedNativeThreads !== undefined &&
                (yield* Ref.get(input.rejectedNativeThreads)).has(nativeThreadId);
              const terminalStatus =
                input.failedRunOrdinals?.has(turnInput.runOrdinal) ||
                rejectedHistory ||
                historyRejection
                  ? "failed"
                  : input.interruptedRunOrdinals?.has(turnInput.runOrdinal)
                    ? "interrupted"
                    : input.cancelledRunOrdinals?.has(turnInput.runOrdinal)
                      ? "cancelled"
                      : "completed";
              const response =
                input.responseByThreadId?.[turnInput.threadId]?.[turnInput.runOrdinal] ??
                input.responseByRunOrdinal[turnInput.runOrdinal] ??
                `${input.driver} response for run ${turnInput.runOrdinal}`;
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}:${turnInput.providerTurnOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.providerTurnOrdinal,
                    status: terminalStatus,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                      ? { promptDropped: true as const }
                      : {}),
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: terminalStatus,
                    title: null,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: rejectedHistory ? "" : response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  ...(terminalStatus === "failed"
                    ? {
                        status: terminalStatus,
                        failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                        failure:
                          input.failure ??
                          makeProviderFailure({
                            message: historyRejection
                              ? "HTTP 400: rejected history."
                              : "Simulated provider failure.",
                            code: "simulated_failure",
                            class: "provider_error",
                          }),
                      }
                    : { status: terminalStatus, failure: null }),
                  ...(historyRejection ? { historyRejection } : {}),
                  threadDisposition: input.brokenRunOrdinals?.has(turnInput.runOrdinal)
                    ? "broken"
                    : "reusable",
                  ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                    ? { promptDropped: true as const }
                    : {}),
                },
              ];
              const reportedUsage = input.tokenUsageByRunOrdinal?.[turnInput.runOrdinal];
              const turnEvent = providerEvents[0];
              if (reportedUsage && turnEvent?.type === "provider_turn.updated") {
                yield* PubSub.publish(events, {
                  ...turnEvent,
                  providerTurn: {
                    ...turnEvent.providerTurn,
                    status: "running",
                    completedAt: null,
                    tokenUsage: { ...reportedUsage, updatedAt: DateTime.formatIso(eventTime) },
                  },
                });
              }
              if (input.brokenRunOrdinals?.has(turnInput.runOrdinal)) {
                yield* PubSub.publish(events, {
                  type: "provider_thread.updated",
                  driver: input.driver,
                  providerThread: {
                    ...turnInput.providerThread,
                    status: "error",
                    updatedAt: eventTime,
                  },
                });
              }
              for (const event of providerEvents) {
                if (historyRejection && event.type === "turn_item.updated") continue;
                yield* PubSub.publish(events, event);
              }
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            unimplemented(input.driver, "readThreadSnapshot unused in provider switch test"),
          rollbackThread: ({ providerThread, target }) => {
            input.rollbackTargets?.push(target);
            return input.rollback === undefined
              ? unimplemented(input.driver, "rollbackThread unused in provider switch test")
              : Effect.succeed({
                  providerThread:
                    input.rollback === "truncates" || providerThread.nativeThreadRef === null
                      ? providerThread
                      : {
                          ...providerThread,
                          ...(input.rollback === "replaces_provider_thread"
                            ? {
                                id: ProviderThreadId.make(`${providerThread.id}:after-rollback`),
                                firstRunOrdinal: null,
                                lastRunOrdinal: null,
                              }
                            : {}),
                          nativeThreadRef: {
                            ...providerThread.nativeThreadRef,
                            nativeId: `${providerThread.nativeThreadRef.nativeId}:after-rollback`,
                          },
                          nativeConversationHeadRef: null,
                        },
                  providerTurns: [],
                  messages: [],
                  runtimeRequests: [],
                });
          },
          forkThread: () =>
            unimplemented(input.driver, "forkThread unused in provider switch test"),
        };
        return runtime;
      }),
  };
}

const GROK_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("grok"),
  model: "grok-build",
} satisfies ModelSelection;

const unverifiedReplacementHarness = <A, E, R>(
  name: string,
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
  body: (helpers: {
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
    readonly dispatchRequest: (
      ordinal: number,
      selection: ModelSelection,
      attachments?: ReadonlyArray<ChatAttachment>,
    ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>;
    readonly awaitSettled: (
      ordinal: number,
    ) => Effect.Effect<
      number,
      Orchestrator.OrchestratorV2Error | EffectWorker.OrchestrationEffectWorkerError
    >;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* ProviderReplayHarness.emptyWorkspace;
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("unverified-replacement:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Unverified replacement",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        return yield* body({
          orchestrator,
          worker,
          dispatchRequest: (ordinal, selection, attachments = []) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`unverified-replacement:${ordinal}`),
              threadId,
              messageId: MessageId.make(`unverified-replacement:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments,
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            }),
          awaitSettled: (ordinal) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" ||
                    event.payload.status === "failed" ||
                    event.payload.status === "interrupted"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            ),
        });
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            ProviderAdapterRegistry.layerFromAdapters(adapters),
            {
              databaseLayer: Sqlite.layerMemory,
              workspace: cwd,
              vcsProcessLayer: layerNoRepositoryGit,
            },
          ),
        ),
        Effect.raceFirst(Effect.forever(TestClock.adjust("100 millis"))),
      );
    }),
  );

it.effect("keeps recovering after the replacement session fails to open", () =>
  Effect.gen(function* () {
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const failResumeOnce = yield* Ref.make(false);
    const failForcedNativeThreadOnce = yield* Ref.make(false);
    yield* unverifiedReplacementHarness(
      "replacement-open-fails",
      [
        makeTestAdapter({
          instanceId: GROK_MODEL_SELECTION.instanceId,
          driver: GROK_DRIVER,
          capabilities: AcpProviderCapabilities,
          modelSelection: GROK_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          failResumeOnce,
          failForcedNativeThreadOnce,
          // Like ACP: a thread marked broken is never resumed.
          brokenRunOrdinals: new Set(),
          nativeThreadGeneration: yield* Ref.make(0),
        }),
      ],
      ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
        Effect.gen(function* () {
          yield* dispatchRequest(1, GROK_MODEL_SELECTION);
          yield* awaitSettled(1);
          const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]?.providerSessionId;
          if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("replacement-open-fails:detach"),
            threadId,
            providerSessionId,
          });
          yield* worker.drain();
          yield* Ref.set(failResumeOnce, true);
          yield* Ref.set(failForcedNativeThreadOnce, true);
          yield* dispatchRequest(2, GROK_MODEL_SELECTION);
          yield* awaitSettled(2);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          if (projection.runs.at(-1)!.status !== "completed") {
            yield* dispatchRequest(3, GROK_MODEL_SELECTION);
            yield* awaitSettled(3);
          }

          const turns = yield* Ref.get(capturedTurns);
          assert.isAbove(turns.length, 1);
          for (const turn of turns.slice(1)) {
            assert.notEqual(turn.nativeThreadId, turns[0]!.nativeThreadId);
          }
        }),
    );
  }),
);

it.effect.each([false, true])(
  "recovers saved oversized arguments only with native ownership (another writer: %s)",
  (anotherWriter) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const activeWriter = yield* Ref.make(false);
      const nativeThreadGeneration = yield* Ref.make(0);
      const image: ChatAttachment = {
        type: "image",
        id: "saved-image",
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 125,
      };
      yield* unverifiedReplacementHarness(
        "saved-oversized-arguments",
        [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: ProviderDriverKind.make("codex"),
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Prior progress" },
            capturedTurns,
            injectedHistory,
            failedRunOrdinals: new Set([2]),
            rejectedNativeThreads: yield* Ref.make<ReadonlySet<string>>(new Set()),
            failure: makeProviderFailure({
              message: JSON.stringify(
                {
                  type: "error",
                  status: 400,
                  error: {
                    type: "invalid_request_error",
                    code: null,
                    param: null,
                    message:
                      "[StringParam] [input[50].arguments] [string_above_max_length] Invalid 'input[50].arguments': string too long. Expected a string with maximum length 1048576, but got a string with length 1067130 instead.",
                  },
                },
                null,
                2,
              ),
              code: "other",
              class: "provider_error",
            }),
            nativeThreadGeneration,
            activeWriter,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CODEX_MODEL_SELECTION);
            yield* awaitSettled(1);
            yield* dispatchRequest(2, CODEX_MODEL_SELECTION, [image]);
            yield* awaitSettled(2);
            const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]?.providerSessionId;
            if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("saved-oversized-arguments:detach"),
              threadId,
              providerSessionId,
            });
            yield* worker.drain();
            yield* Ref.set(activeWriter, anotherWriter);
            yield* dispatchRequest(3, CODEX_MODEL_SELECTION);
            yield* awaitSettled(3);
            const projection = yield* orchestrator.getThreadProjection(threadId);
            const turns = yield* Ref.get(capturedTurns);
            if (anotherWriter) {
              assert.equal(yield* Ref.get(nativeThreadGeneration), 1);
              assert.lengthOf(turns, 2);
              assert.equal(projection.runs[2]?.status, "failed");
              assert.equal(
                projection.providerThreads[0]?.nativeThreadRef?.nativeId,
                turns[1]!.nativeThreadId,
              );
              return;
            }
            assert.deepEqual(
              projection.runs.map((run) => run.status),
              ["completed", "failed", "completed"],
            );
            assert.lengthOf(turns, 3);
            assert.deepEqual(turns[2]!.attachments, [image]);
            assert.notEqual(turns[2]!.nativeThreadId, turns[1]!.nativeThreadId);
            assert.equal(turns[2]!.text, "Request 3");
            const history = JSON.stringify(yield* Ref.get(injectedHistory));
            assert.include(history, "Prior progress");
            assert.notInclude(history, "Request 3");
          }),
      ).pipe(
        Effect.provideService(ForkHooks, {
          ...(yield* ForkHooks.pipe(Effect.provide(ForkHooks.noop))),
          codexHistoryRejection,
        }),
      );
    }),
);

it.effect.each([
  "switch",
  "same model",
  "oversized arguments",
  "second rejection",
  "stop during handoff",
  "stop during rotation",
  "pending update",
] as const)("handles Codex history rejection: %s", (scenario) =>
  Effect.gen(function* () {
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const paused = yield* Deferred.make<void>();
    const pendingUpdate =
      scenario === "pending update" || scenario === "same model" || scenario === "second rejection";
    const sessionClosed = yield* Deferred.make<void>();
    const superseded = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const pause = Deferred.succeed(paused, undefined).pipe(Effect.andThen(Deferred.await(resume)));
    const unloaded: Array<string | null | undefined> = [];
    const selection =
      scenario === "same model" || scenario === "oversized arguments"
        ? CODEX_MODEL_SELECTION
        : { ...CODEX_MODEL_SELECTION, model: "gpt-5.4" };
    yield* unverifiedReplacementHarness(
      `codex-history:${scenario}`,
      [
        {
          ...makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: ProviderDriverKind.make("codex"),
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Answer from the original native session" },
            capturedTurns,
            injectedHistory,
            unloadThread: ({ providerThread }) =>
              Effect.sync(() => {
                unloaded.push(providerThread.nativeThreadRef?.nativeId);
              }),
            ...(scenario === "stop during handoff" ? { beforeInjection: pause } : {}),
            ...(scenario === "stop during rotation" ? { beforeForcedNativeThread: pause } : {}),
            ...(pendingUpdate
              ? {
                  holdRunOrdinal: 2,
                  holdFirstTurn: paused,
                  releaseFirstTurn: resume,
                  sessionClosed,
                }
              : {}),
            rejectHistory:
              scenario === "oversized arguments"
                ? "oversized_tool_arguments"
                : "rejected_reasoning_history",
            repeatRejection: scenario === "second rejection",
            nativeThreadGeneration: yield* Ref.make(0),
          }),
          ...(pendingUpdate ? { superseded: Deferred.await(superseded) } : {}),
        },
      ],
      ({ orchestrator, dispatchRequest, awaitSettled }) =>
        Effect.gen(function* () {
          yield* dispatchRequest(1, CODEX_MODEL_SELECTION);
          yield* awaitSettled(1);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
            "completed",
          );
          yield* dispatchRequest(2, selection);
          if (pendingUpdate) {
            yield* Deferred.await(paused);
            yield* Deferred.succeed(superseded, undefined);
            yield* Deferred.succeed(resume, undefined);
          }
          if (scenario === "stop during handoff" || scenario === "stop during rotation") {
            yield* Deferred.await(paused);
            const activity = yield* PreviewAgentActivity;
            const changes = yield* activity.changes;
            assert.isTrue(yield* activity.active(threadId));
            yield* orchestrator.dispatch({
              type: "run.interrupt",
              commandId: CommandId.make("stop-during-handoff"),
              threadId,
              runId: (yield* orchestrator.getThreadProjection(threadId)).runs[1]!.id,
            });
            yield* awaitSettled(2);
            yield* Deferred.succeed(resume, undefined);
            yield* PubSub.take(changes).pipe(Effect.timeout("2 seconds"));
            assert.isFalse(yield* activity.active(threadId));
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs[1]?.status,
              "interrupted",
            );
            const started = yield* Ref.get(capturedTurns);
            assert.lengthOf(started, 2);
            assert.deepEqual(unloaded, [
              scenario === "stop during rotation"
                ? `codex:${threadId}:1`
                : started[0]!.nativeThreadId,
            ]);
            return;
          }
          yield* awaitSettled(2);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            projection.runs[1]?.status,
            scenario === "switch" ||
              scenario === "pending update" ||
              scenario === "oversized arguments"
              ? "completed"
              : "failed",
          );
          if (pendingUpdate) yield* Deferred.await(sessionClosed).pipe(Effect.timeout("2 seconds"));
          const turns = yield* Ref.get(capturedTurns);
          const history = yield* Ref.get(injectedHistory);
          if (scenario === "same model") {
            assert.lengthOf(turns, 2);
            assert.equal(turns[0]!.nativeThreadId, turns[1]!.nativeThreadId);
            assert.isEmpty(history);
            return;
          }

          assert.lengthOf(turns, 3);
          const [original, rejected, replacement] = turns;
          assert.isString(original!.nativeThreadId);
          assert.equal(rejected!.nativeThreadId, original!.nativeThreadId);
          assert.isString(replacement!.nativeThreadId);
          assert.deepEqual(unloaded, [original!.nativeThreadId]);
          assert.notEqual(replacement!.nativeThreadId, rejected!.nativeThreadId);
          assert.isAbove(replacement!.providerTurnOrdinal!, rejected!.providerTurnOrdinal!);
          for (const attempt of [rejected!, replacement!]) {
            assert.equal(attempt.threadId, threadId);
            assert.deepEqual(attempt.modelSelection, selection);
            assert.equal(attempt.text, "Request 2");
          }
          const serializedHistory = JSON.stringify(history);
          assert.lengthOf(serializedHistory.match(/Request 1/g) ?? [], 1);
          assert.lengthOf(
            serializedHistory.match(/Answer from the original native session/g) ?? [],
            1,
          );
          assert.notInclude(serializedHistory, "Request 2");
          if (scenario === "second rejection" || scenario === "pending update") return;

          const activeAttempt = projection.providerTurns.find(
            (turn) =>
              turn.runAttemptId === projection.runs[1]!.activeAttemptId &&
              turn.status === "completed",
          );
          assert.exists(activeAttempt);
          assert.equal(
            activeAttempt?.nativeThreadRef?.nativeId ??
              projection.providerThreads.find(
                (thread) => thread.id === activeAttempt?.providerThreadId,
              )?.nativeThreadRef?.nativeId,
            replacement!.nativeThreadId,
          );

          yield* dispatchRequest(3, selection);
          yield* awaitSettled(3);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs[2]?.status,
            "completed",
          );
          const subsequentTurns = yield* Ref.get(capturedTurns);
          assert.lengthOf(subsequentTurns, 4);
          assert.equal(subsequentTurns[3]!.nativeThreadId, replacement!.nativeThreadId);
          assert.equal(subsequentTurns[3]!.text, "Request 3");
          assert.deepEqual(yield* Ref.get(injectedHistory), history);
        }),
    );
  }),
);
