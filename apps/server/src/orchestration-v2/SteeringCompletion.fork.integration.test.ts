import * as TestClock from "effect/testing/TestClock";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  EventId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { freshDatabase } from "../../testkit/FreshDatabase.ts";
import { layerNoRepositoryGit } from "../../testkit/NoRepositoryGit.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { PROMPT_SUGGESTION_INSTRUCTION } from "@t3tools/provider-core/server/promptSuggestion";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeCodemodeTasks } from "../fork/mcp/codemodeTasks.ts";
import { beforeQueuedDelivery } from "../fork/queueBan/queueBan.ts";
import { ForkHooks, ForkRefusal } from "../fork/ForkHooks.ts";

const queueRefusal = "The fork refused queue delivery.";

const driver = ProviderDriverKind.make("codex");

const instanceId = ProviderInstanceId.make("codex");

const modelSelection = { instanceId, model: "test-model" };

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};

const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  scenario:
    | string
    | {
        readonly name: string;
        readonly samplePrompt: NonNullable<
          ProviderAdapter.ProviderAdapterSessionRuntime["samplePrompt"]
        >;
      },
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterSteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]> = [],
  needsOwnTurn?: ProviderAdapter.ProviderAdapter["Service"]["needsOwnTurn"],
  supportsSteerReceipts = false,
) {
  const { name, samplePrompt } =
    typeof scenario === "string" ? { name: scenario, samplePrompt: undefined } : scenario;
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "opencode");
  const cwd = yield* ProviderReplayHarness.emptyWorkspace;
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilities,
    turns: {
      ...CodexProviderCapabilities.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    ...(needsOwnTurn === undefined ? {} : { needsOwnTurn }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterTurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          ...(samplePrompt ? { samplePrompt } : {}),
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          ...(supportsSteerReceipts ? { supportsSteerReceipts: true as const } : {}),
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    {
      databaseLayer: freshDatabase,
      runEffectWorker: false,
      workspace: cwd,
      vcsProcessLayer: layerNoRepositoryGit,
      settings: { promptSuggestionsEnabled: samplePrompt !== undefined },
    },
  );
  const startTurn = Effect.fn("startTurn")(function* (threadId: ThreadId, text: string) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(text),
      threadId,
      messageId: MessageId.make(`message:${text}`),
      text,
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
  });
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    yield* startTurn(threadId, "first");
    return threadId;
  });
  return {
    cwd,
    events,
    started,
    steered,
    steeredSelections,
    interrupted,
    layer,
    startFirstTurn,
    startTurn,
  };
});

it.effect.each(
  (
    [
      [false, "during delivery", true],
      [false, "before dispatch"],
      [true, "after delivery"],
      [true, "without native steering"],
      [true, "with interrupting native steering"],
      [true, "settled only"],
      [false, "during continuation"],
      ["question", "during delivery"],
    ] as const
  ).map(([kind, timing, refuse = false]) => ({
    refuse,
    mailbox: kind === true,
    question: kind === "question",
    timing,
    label:
      kind === "question" ? "delegated task question" : kind ? "mailbox notification" : "steering",
  })),
)("$label completion wins $timing ($refuse)", ({ mailbox, question, timing, refuse }) =>
  Effect.gen(function* () {
    const cwd = yield* ProviderReplayHarness.emptyWorkspace;
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
    const steerEntered = yield* Deferred.make<void>();
    const rejectSteer = yield* Deferred.make<void>();
    let steerCalls = 0;
    const fallbackInputs: Array<Parameters<ForkHooks["Service"]["beforeQueuedDelivery"]>[0]> = [];
    const hooks = refuse
      ? Layer.succeed(ForkHooks, {
          agentWorkspace: ForkHooks.keepAgentWorktree,
          beforeAgentRun: ForkHooks.allowAgentRun,
          runtimeInstructions: () => Effect.undefined,
          beforeQueuedDelivery: (input) =>
            Effect.suspend(() => {
              if (input.reason !== "declinedSteer") return Effect.void;
              fallbackInputs.push(input);
              return Effect.fail(new ForkRefusal({ message: "Completion-race fallback refused" }));
            }),
        })
      : ForkHooks.noop;

    const capabilities = {
      ...CodexProviderCapabilities,
      turns: {
        ...CodexProviderCapabilities.turns,
        supportsActiveSteering: timing !== "without native steering",
        activeSteeringInterruptsTools: timing === "with interrupting native steering",
      },
    };
    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(capabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Effect.gen(function* () {
                started.push(turn);
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver,
                      nativeId: `native:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: (turn) =>
              Effect.gen(function* () {
                steerCalls += 1;
                if (timing === "after delivery" || timing === "during continuation") return;
                yield* Deferred.succeed(steerEntered, undefined);
                yield* Deferred.await(rejectSteer);
                return yield* new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn already completed",
                });
              }),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:steering-completion");
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:steering-completion"),
        title: "Steering race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("first"),
        threadId,
        messageId: MessageId.make("message:first"),
        text: "first",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const first = started[0]!;
      const messageId = MessageId.make("message:steering");
      const taskId = NodeId.make("task:mailbox");
      if (mailbox) {
        const sink = yield* EventSink.EventSinkV2;
        const current = yield* orchestrator.getThreadProjection(threadId);
        const parentRun = current.runs.find((run) => run.id === first.runId)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make("mailbox:cohort"),
              type: "run.updated",
              threadId,
              runId: first.runId,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("mailbox:task"),
              type: "subagent.updated",
              threadId,
              runId: first.runId,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: first.runId,
                parentNodeId: first.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background test",
                model: null,
                completionWake: timing === "settled only" ? "settled_only" : "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
      }
      if (question) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
      }
      const dispatchSteer = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer"),
        threadId,
        messageId,
        text: "fix the popover",
        attachments: [
          {
            type: "image",
            id: "steering-screenshot",
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 10,
          },
        ],
        dispatchMode:
          mailbox || question
            ? { type: "queue_after_active" }
            : { type: "steer_active", targetRunId: first.runId },
        createdBy: mailbox || question ? "agent" : "user",
        creationSource: mailbox || question ? "server" : "web",
        ...(question
          ? {
              notification: {
                source: { kind: "delegated_task", taskIds: [taskId] },
                outcome: "updated",
                summary: "Delegated task has a question",
              },
            }
          : {}),
        ...(mailbox
          ? {
              delegatedCompletion: {
                parentRunId: first.runId,
                generation: 1,
                taskIds: [taskId],
              },
            }
          : {}),
      });
      if (timing !== "before dispatch") yield* dispatchSteer;
      if (timing === "during continuation") {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const turn = projection.providerTurns[0]!;
        const failed = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "failed",
        );
        yield* Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...turn, status: "failed", completedAt: yield* DateTime.now },
        });
        yield* Fiber.join(failed);
        yield* worker.drain();
        assert.equal(steerCalls, 1);
        assert.lengthOf(started, 1);
        const continued = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(continued.runs[0]?.status, "running");
        assert.equal(
          continued.messages.find((message) => message.id === messageId)?.runId,
          first.runId,
        );
        return;
      }
      if (timing === "after delivery") yield* worker.drain();
      const delivery =
        timing === "during delivery" ? yield* worker.runOnce().pipe(Effect.forkScoped) : null;
      if (delivery !== null) yield* Deferred.await(steerEntered);
      const completed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === first.runId &&
          event.payload.status === "completed",
      );
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const turn = projection.providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: first.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      if (delivery !== null) {
        yield* Deferred.succeed(rejectSteer, undefined);
        yield* Fiber.join(delivery);
      }
      if (refuse) {
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(fallbackInputs, [
          { messageId, threadId, creationSource: "web", reason: "declinedSteer" },
        ]);
        assert.isFalse(after.runs.some((run) => run.userMessageId === messageId));
        assert.equal(
          after.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "cancelled",
        );
        assert.isTrue(
          after.turnItems.some(
            (item) =>
              item.type === "system_notice" &&
              item.message?.includes("Completion-race fallback refused"),
          ),
        );
        yield* worker.drain();
        assert.lengthOf(fallbackInputs, 1);
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const effects = yield* outbox.listByCommandId(CommandId.make("steer"));
        assert.equal(
          effects.find((effect) => effect.request.type === "provider-turn.steer")?.status,
          "succeeded",
        );
        return;
      }
      if (delivery !== null && !question) {
        const requeued = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(requeued.runs.some((run) => run.status === "queued"));
        assert.isFalse(
          requeued.visibleTurnItems.some(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ),
          "a steer that fell back to the queue must not appear delivered",
        );
        const item = requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        );
        assert.equal(item?.status, "pending");
      }
      if (timing === "before dispatch") yield* dispatchSteer;
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      if (timing === "after delivery") {
        assert.equal(steerCalls, 1);
        assert.equal(started.length, 1);
        if (mailbox) {
          const delivered = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(delivered.subagents[0]?.completionDelivery?.state, "delivered");
          assert.equal(delivered.subagents[0]?.completionDelivery?.observedByRunId, null);
          assert.equal(delivered.runs[0]?.delegatedCompletion?.delivery, null);
          assert.equal(
            delivered.turnItems.filter((item) => item.type === "notification").length,
            1,
          );
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("duplicate-acceptance"),
            threadId,
            messageId,
          });
          yield* worker.drain();
          assert.equal(steerCalls, 1);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make("read-result"),
            parentThreadId: threadId,
            taskId,
            observedByRunId: first.runId,
          });
          const acknowledged = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(acknowledged.subagents[0]?.completionDelivery?.state, "acknowledged");
        }
        return;
      }
      assert.equal(started.length, 2);
      assert.equal(started[1]?.message.messageId, messageId);
      if (mailbox) assert.include(started[1]?.message.text ?? "", String(taskId));
      else assert.equal(started[1]?.message.text, "fix the popover");
      assert.deepEqual(started[1]?.message.attachments, [
        {
          type: "image",
          id: "steering-screenshot",
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ]);
      assert.equal(steerCalls, timing === "during delivery" ? 1 : 0);
      const final = yield* orchestrator.getThreadProjection(threadId);
      if (question) {
        assert.deepEqual(final.thread.modelSelection, composerSelection);
        assert.deepEqual(started[1]?.modelSelection, composerSelection);
      }
      if (!mailbox && !question) {
        assert.equal(
          final.turnItems.find(
            (item) => item.type === "user_message" && item.messageId === messageId,
          )?.status,
          "completed",
        );
      }
      assert.equal(final.messages.filter((message) => message.id === messageId).length, 1);
      assert.equal(
        final.messages.find((message) => message.id === messageId)?.runId,
        started[1]?.runId,
      );
      assert.equal(
        final.turnItems.filter((item) =>
          mailbox || question
            ? item.type === "notification"
            : item.type === "user_message" && item.messageId === messageId,
        ).length,
        1,
      );
      if (!mailbox && !question) {
        assert.equal(
          final.visibleTurnItems.filter(
            ({ item }) => item.type === "user_message" && item.messageId === messageId,
          ).length,
          1,
        );
      }
      yield* worker.drain();
      assert.equal(started.length, 2);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `steering-completion-${timing}` },
          ProviderAdapterRegistry.layerSingle(adapter),
          {
            databaseLayer: freshDatabase,
            runEffectWorker: false,
            workspace: cwd,
            vcsProcessLayer: layerNoRepositoryGit,
          },
        ).pipe(Layer.provide(hooks)),
      ),
    );
  }),
);

it.effect.each([
  "read",
  "unread",
  "stopped",
  "not steerable",
  "no receipts",
  "lost race",
  "child completion before recovery",
  "partial",
  "recovery",
  "other session",
  "input limit",
  "different source",
  "queued during completion",
  "recovery retry rejected",
  "recovery retry succeeds",
  "recovering a user steer after Stop",
] as const)("delivers Codemode results without extra turns when %s", (mode) =>
  Effect.gen(function* () {
    const boundary = mode === "input limit" || mode === "different source";
    const receipts: boolean[] = [];
    const { layer, startFirstTurn, started, steered, interrupted, events } =
      yield* nextTurnSelectionHarness(
        "codemode-results",
        false,
        mode !== "not steerable" && !boundary,
        Effect.void,
        true,
        undefined,
        (turn) => {
          receipts.push(turn.requireSteerReceipt === true);
          return mode === "lost race"
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: turn.providerTurnId,
                  cause: "turn ended before the adapter received the steer",
                }),
              )
            : Effect.void;
        },
        [],
        undefined,
        mode !== "no receipts",
      );
    const hooks = Layer.effect(
      ForkHooks,
      Effect.gen(function* () {
        return { ...(yield* ForkHooks), codemodeTasks: yield* makeCodemodeTasks };
      }),
    ).pipe(Layer.provide(ForkHooks.noop));
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const sourceRunId = started[0]!.runId;
      const session =
        mode === "other session" ? "different" : started[0]!.providerThread.providerSessionId;
      const queued =
        boundary || mode === "not steerable" || mode === "other session" || mode === "no receipts";
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const outcomes = ["completed", "failed", "completed"] as const;
      const results = outcomes.map((outcome, index) => {
        const task = `codemode-00000000-0000-0000-0000-00000000000${index}`;
        const messageId = MessageId.make(`codemode:${session}:${task}`);
        const summary = `Codemode ${task} ${outcome}`;
        const text = `${summary}:\nresult ${index}`;
        return {
          messageId,
          text:
            mode === "input limit" && index === 2
              ? text.padEnd(PROVIDER_SEND_TURN_MAX_INPUT_CHARS, "x")
              : text,
          notification: {
            source: { kind: "background_task" as const },
            sourceRunId:
              mode === "different source" && index === 2 ? RunId.make("another-run") : sourceRunId,
            outcome,
            summary,
          },
        };
      });
      const send = (result: (typeof results)[number]) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`provider-continuation:${result.messageId}`),
          threadId,
          ...result,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
      const retry = mode === "recovery retry rejected" || mode === "recovery retry succeeds";
      const mixedQueue = mode === "queued during completion" || retry;
      const beforeEnd = mixedQueue ? results.slice(0, retry ? 1 : 2) : results;
      for (const result of beforeEnd) yield* send(result);
      yield* worker.drain();
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const texts = results.map((result) => result.text);
      const { codemodeTasks } = yield* ForkHooks;
      assert.isDefined(codemodeTasks);
      if (mode === "read") {
        const notices = projection.turnItems.filter((item) => item.type === "notification");
        for (const [index, item] of notices.entries()) {
          const input = { threadId, itemId: item.id };
          const stored = { item: yield* orchestrator.getTurnItem(input) };
          assert.deepEqual(yield* codemodeTasks.withResultDetail(input, stored, orchestrator), {
            item: {
              ...item,
              summary: `Codemode ex00000000 ${item.outcome}`,
              detail: `result ${index}`,
            },
          });
        }
        const item = notices[0]!;
        const message = projection.messages.find((row) => row.id === results[0]!.messageId)!;
        const input = { threadId, itemId: item.id };
        for (const bad of [
          { ...message, createdBy: "user" as const },
          { ...message, role: "assistant" as const },
          { ...message, threadId: ThreadId.make("different") },
          { ...message, runId: RunId.make("different") },
        ]) {
          const threads = {
            getMessagesById: () => Effect.succeed(new Map([[message.id, bad]])),
          };
          assert.deepEqual(yield* codemodeTasks.withResultDetail(input, { item }, threads), {
            item: null,
          });
        }
        for (const other of [
          { ...item, id: TurnItemId.make(`${item.id}%`) },
          { ...item, id: TurnItemId.make(item.id.replace("%3Acodemode-", "%3acodemode-")) },
          { ...item, threadId: ThreadId.make("elsewhere") },
          { ...item, sourceRunId: RunId.make("another-run") },
          { ...item, outcome: "failed" as const },
        ]) {
          const input = { threadId: other.threadId, itemId: other.id };
          assert.deepEqual(
            yield* codemodeTasks.withResultDetail(input, { item: other }, orchestrator),
            {
              item: null,
            },
          );
        }
      }
      assert.deepEqual(steered, queued ? [] : texts.slice(0, beforeEnd.length));
      assert.deepEqual(
        receipts,
        steered.map(() => true),
      );
      assert.deepEqual(interrupted, []);
      const turn = projection.providerTurns[0]!;
      if (!queued) {
        assert.lengthOf(projection.runs, 1);
        assert.deepEqual(
          projection.turnItems.flatMap((item) =>
            item.type === "notification" ? [[item.outcome, item.status]] : [],
          ),
          beforeEnd.map(({ notification }) => [notification.outcome, "pending"]),
        );
      }
      if (mode === "child completion before recovery") {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const taskId = NodeId.make("node:followup");
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:before-steer-recovery"),
          events: [
            {
              type: "run.updated",
              id: EventId.make("event:before-steer-recovery"),
              threadId,
              runId: sourceRunId,
              occurredAt: now,
              payload: {
                ...projection.runs[0]!,
                delegatedTaskId: taskId,
                status: "completed",
                completedAt: now,
              },
            },
          ],
        });
        assert.deepEqual(
          [
            yield* orchestrator.delegatedTaskResultPending(threadId),
            yield* orchestrator.delegatedTaskResultPending(threadId, taskId),
          ],
          [true, true],
        );
        return;
      }
      if (mode === "read" || mode === "partial" || mode === "recovery") {
        for (const result of mode === "partial" ? results.slice(0, 1) : results) {
          const received = yield* watch(
            (event) =>
              event.type === "turn-item.updated" &&
              event.payload.type === "notification" &&
              event.payload.status === "completed" &&
              event.payload.summary === result.notification.summary,
          );
          yield* Queue.offer(events, {
            type: "steer.updated",
            driver,
            threadId,
            runId: sourceRunId,
            messageId: result.messageId,
            status: "completed",
          });
          yield* Fiber.join(received);
        }
      }
      if (mode === "stopped" || mode === "recovering a user steer after Stop") {
        const dropped = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "notification" &&
            event.payload.status === "cancelled",
        );
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("stop"),
          threadId,
          runId: sourceRunId,
          holdQueue: true,
        });
        yield* worker.drain();
        yield* Fiber.join(dropped);
        const stopped = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(stopped.runs, 1);
        assert.isFalse(
          stopped.turnItems.some(
            (item) => item.type === "system_notice" && item.message?.includes(texts[1]!),
          ),
        );
        if (mode === "stopped") return;
        const running = yield* watch(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        );
        const user = {
          type: "message.dispatch",
          threadId,
          createdBy: "user",
          creationSource: "web",
          attachments: [],
        } as const;
        yield* orchestrator.dispatch({
          ...user,
          commandId: CommandId.make("resume"),
          messageId: MessageId.make("resume"),
          text: "Resume",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        yield* Fiber.join(running);
        const runId = started[1]!.runId;
        const messageId = MessageId.make("steer-after-stop");
        yield* orchestrator.dispatch({
          ...user,
          commandId: CommandId.make("steer-after-stop"),
          messageId,
          text: "Use red",
          dispatchMode: { type: "steer_active", targetRunId: runId },
        });
        yield* worker.drain();
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        const steer = resumed.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === messageId,
        )!;
        const result = projection.turnItems.find((item) => item.type === "notification")!;
        const run = resumed.runs.find((candidate) => candidate.id === runId)!;
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          commandId: CommandId.make("command:runtime-reconcile:after-stop"),
          events: [
            {
              id: EventId.make("result-at-stop"),
              type: "turn-item.updated",
              threadId,
              runId: sourceRunId,
              occurredAt: now,
              payload: { ...result, updatedAt: now },
            },
            {
              id: EventId.make("unread-user"),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...steer, status: "pending", completedAt: null, updatedAt: now },
            },
            {
              id: EventId.make("ended-user"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* worker.drain();
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          recovered.turnItems.find((item) => item.id === result.id)?.status,
          "cancelled",
        );
        assert.deepEqual(
          started.slice(2).map((turn) => turn.message.text),
          ["Use red"],
        );
        return;
      }
      const completed = yield* watch(
        (event) => event.type === "run.updated" && event.payload.status === "completed",
      );
      const replay =
        mode !== "read" && mode !== "recovery" && !queued
          ? yield* watch(
              (event) => event.type === "run.updated" && event.payload.status === "starting",
            )
          : null;
      const closed = mixedQueue
        ? yield* watch(
            (event) =>
              event.type === "provider-turn.updated" && event.payload.status === "completed",
          )
        : null;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      if (closed !== null) {
        yield* Fiber.join(closed);
        yield* send(results[2]!);
        const mixed = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          mixed.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
          [results[2]!.messageId],
        );
      }
      if (retry) {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const rejected = mode === "recovery retry rejected";
        for (const prefix of rejected ? ["unread-steer", "unread-steer-retry"] : ["unread-steer"]) {
          yield* sink.commitRejectedCommand({
            commandId: CommandId.make(`command:${prefix}:${sourceRunId}:${results[0]!.messageId}`),
            threadId,
            commandType: "message.dispatch",
            rejectedAt: now,
            error: "Rejected before queue placement",
          });
        }
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:recovery-retry"),
          events: [
            {
              type: "run.updated",
              id: EventId.make("event:recovery-retry"),
              threadId,
              runId: sourceRunId,
              occurredAt: now,
              payload: { ...projection.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* worker.drain();
        assert.deepEqual(
          started.slice(1).map((turn) => turn.message.text),
          rejected ? [] : [texts[0] + "\n\n" + texts[2]],
        );
        if (rejected) {
          yield* orchestrator.resumeQueuedRuns;
          yield* worker.drain();
          assert.lengthOf(started, 1);
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            held.turnItems.some(
              (item) =>
                item.type === "notification" &&
                item.status === "pending" &&
                item.runId === sourceRunId,
            ),
          );
          assert.deepEqual(
            held.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
            [results[2]!.messageId],
          );
        }
        return;
      }
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: started[0]!.runOrdinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(completed);
      yield* worker.drain();
      if (mode === "read") assert.isFalse(yield* orchestrator.delegatedTaskResultPending(threadId));
      if (mode === "recovery") {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: projection.turnItems.flatMap((item) =>
            item.type !== "notification"
              ? []
              : [
                  {
                    id: EventId.make(`interrupted-receipt:${item.id}`),
                    type: "turn-item.updated" as const,
                    threadId,
                    runId: sourceRunId,
                    occurredAt: now,
                    payload: { ...item, updatedAt: now },
                  },
                ],
          ),
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
      }
      if (replay !== null) yield* Fiber.join(replay);
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      assert.deepEqual(
        started.slice(1).map((turn) => turn.message.text),
        mode === "read"
          ? []
          : [texts.slice(mode === "partial" ? 1 : 0, boundary ? 2 : undefined).join("\n\n")],
      );
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        after.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        boundary ? [results[2]!.messageId] : [],
      );
      assert.isFalse(
        after.turnItems.some((item) => item.type === "notification" && item.status === "pending"),
      );
      if (mode === "read") {
        const late = results[1]!;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("provider-continuation:late"),
          threadId,
          ...late,
          messageId: MessageId.make(
            `codemode:${session}:codemode-00000000-0000-0000-0000-000000000004`,
          ),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        yield* worker.drain();
        assert.deepEqual(
          started.slice(1).map((run) => run.message.text),
          [late.text],
        );
        return;
      }
      if (mode === "not steerable") {
        const item = after.visibleTurnItems.find(
          ({ item }) => item.type === "notification" && item.runId === started[1]!.runId,
        )!.item;
        if (item.type !== "notification") assert.fail("missing result batch");
        const input = { threadId, itemId: item.id };
        const stored = { item: yield* orchestrator.getTurnItem(input) };
        assert.deepEqual(yield* codemodeTasks.withResultDetail(input, stored, orchestrator), {
          item: { ...item, detail: texts.join("\n\n") },
        });
      }
      assert.deepEqual(
        after.visibleTurnItems.flatMap(({ item }) =>
          item.type === "notification" && item.runId !== sourceRunId
            ? [[item.runId, item.outcome]]
            : [],
        ),
        [[started[1]!.runId, "failed"]],
      );
    }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(hooks))));
  }),
);

const completeTurn = Effect.fn("completeTurn")(function* (
  events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>,
  turn: ProviderAdapter.ProviderAdapterTurnInput,
  text: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const completed = yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "run.updated" &&
        event.payload.id === turn.runId &&
        event.payload.status === "completed",
    ),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  );
  const now = yield* DateTime.now;
  const messageId = MessageId.make(`reply:${turn.runId}`);
  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
  yield* Queue.offer(events, {
    type: "message.updated",
    driver,
    message: {
      id: messageId,
      threadId: turn.threadId,
      runId: turn.runId,
      nodeId: turn.rootNodeId,
      createdBy: "agent",
      creationSource: "provider",
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* Queue.offer(events, {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: TurnItemId.make(`item:${messageId}`),
      threadId: turn.threadId,
      runId: turn.runId,
      nodeId: turn.rootNodeId,
      providerThreadId: turn.providerThread.id,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: turn.providerTurnOrdinal * 100 + 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId,
      text,
      streaming: false,
    },
  });
  yield* Queue.offer(events, {
    type: "turn.terminal",
    driver,
    providerThreadId: turn.providerThread.id,
    providerTurnId,
    runOrdinal: turn.runOrdinal,
    status: "completed",
    failure: null,
    threadDisposition: "reusable",
  });
  yield* Fiber.join(completed);
  yield* worker.drain();
});

it.effect.each([false, true])("publishes a prediction from committed messages (long: %s)", (long) =>
  Effect.gen(function* () {
    const calls: unknown[] = [];
    const { layer, startFirstTurn, events, started } = yield* nextTurnSelectionHarness({
      name: "visible-prediction",
      samplePrompt: ({ modelSelection: { model } }, request) =>
        Effect.sync(() => {
          calls.push({ model, request });
          return "Run the tests";
        }),
    });
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManagerV2;
      const threadId = yield* startFirstTurn;
      const turn = started[0]!;
      yield* completeTurn(events, turn, long ? "x".repeat(160_000) + "done" : "done");
      const suggestion = yield* manager.subscribePromptSuggestion(threadId).pipe(
        Stream.filter((value) => value !== null),
        Stream.runHead,
      );
      const messages = long
        ? [{ role: "assistant", text: "x".repeat(127_996) + "done" }]
        : [
            { role: "user", text: "first" },
            { role: "assistant", text: "done" },
          ];
      assert.deepEqual(calls, [
        {
          model: runSelection.model,
          request: {
            history: [
              "Visible conversation, one JSON array of messages per run:",
              JSON.stringify(messages),
            ],
            instruction: PROMPT_SUGGESTION_INSTRUCTION,
          },
        },
      ]);
      assert.equal(suggestion._tag === "Some" && suggestion.value.text, "Run the tests");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("extends the same prediction history after an idle session reopens", () =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<ReadonlyArray<string>>();
    const { layer, startFirstTurn, startTurn, events, started } = yield* nextTurnSelectionHarness({
      name: "reopened-prediction",
      samplePrompt: (_, { history }) => Queue.offer(requests, history).pipe(Effect.as(null)),
    });
    yield* Effect.gen(function* () {
      const manager = yield* ProviderSessionManagerV2;
      const threadId = yield* startFirstTurn;
      const finishTurn = Effect.gen(function* () {
        yield* completeTurn(events, started.at(-1)!, "x".repeat(30_000));
        return yield* Queue.take(requests);
      });
      const nextTurn = (text: string) => startTurn(threadId, text).pipe(Effect.andThen(finishTurn));
      yield* finishTurn;
      yield* nextTurn("second");
      const before = yield* nextTurn("third");
      yield* manager.closeInstance(instanceId);
      const after = yield* nextTurn("fourth");
      assert.equal(started.length, 4);
      assert.equal(before.length, 4);
      assert.deepEqual(after.slice(0, -1), before);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("requests predictions only while the thread is a main thread", () =>
  Effect.gen(function* () {
    const requests = yield* Queue.unbounded<string>();
    const { layer, startFirstTurn, startTurn, events, started } = yield* nextTurnSelectionHarness({
      name: "main-thread-prediction",
      samplePrompt: (_, { history }) =>
        Queue.offer(requests, history.at(-1) ?? "").pipe(Effect.as(null)),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = yield* startFirstTurn;
      const setSideChat = Effect.fnUntraced(function* (sideChat: boolean) {
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* sink.write({
          events: [
            {
              id: EventId.make(`event:side-chat:${sideChat}`),
              type: "thread.metadata-updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, lineage: { ...thread.lineage, sideChat } },
            },
          ],
        });
      });
      yield* completeTurn(events, started.at(-1)!, "done");
      assert.include(yield* Queue.take(requests), "first");
      yield* setSideChat(true);
      yield* startTurn(threadId, "second");
      assert.isTrue(started.at(-1)!.appThread.lineage.sideChat);
      yield* completeTurn(events, started.at(-1)!, "done");
      yield* setSideChat(false);
      yield* startTurn(threadId, "third");
      yield* completeTurn(events, started.at(-1)!, "done");
      assert.include(yield* Queue.take(requests), "third");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("queues an MCP-attributed scheduled fire but refuses a direct MCP send", () =>
  Effect.gen(function* () {
    const { layer, startFirstTurn } = yield* nextTurnSelectionHarness("scheduled-mcp-queue");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const command = {
        type: "message.dispatch",
        commandId: CommandId.make("scheduled-mcp-queue"),
        threadId,
        messageId: MessageId.make("message:scheduled-mcp-queue"),
        text: "run the scheduled task",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const refusal = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.include(refusal.message, 'Use mode "auto"');
      yield* orchestrator.dispatch({
        ...command,
        scheduledTaskId: ScheduledTaskId.make("scheduled-task"),
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((run) => run.userMessageId === command.messageId)?.status,
        "queued",
      );
    }).pipe(
      Effect.provide(
        layer.pipe(
          Layer.provide(
            Layer.succeed(ForkHooks, {
              agentWorkspace: ForkHooks.keepAgentWorktree,
              beforeAgentRun: ForkHooks.allowAgentRun,
              beforeQueuedDelivery,
              runtimeInstructions: () => Effect.undefined,
            }),
          ),
        ),
      ),
    );
  }),
);

it.effect.each(["mcp", "web", "server"] as const)(
  "beforeQueuedDelivery sees %s and refuses before writing a receipt",
  (creationSource) =>
    Effect.gen(function* () {
      const { layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `fork-queue-${creationSource}`,
      );
      let shouldRefuse = true;
      const inputs: Array<Parameters<ForkHooks["Service"]["beforeQueuedDelivery"]>[0]> = [];
      const hooks = Layer.succeed(ForkHooks, {
        agentWorkspace: ForkHooks.keepAgentWorktree,
        beforeAgentRun: ForkHooks.allowAgentRun,
        beforeQueuedDelivery: (input) =>
          Effect.suspend(() => {
            inputs.push(input);
            return shouldRefuse
              ? Effect.fail(new ForkRefusal({ message: queueRefusal }))
              : Effect.void;
          }),
        runtimeInstructions: () => Effect.undefined,
      });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = yield* startFirstTurn;
        const command = {
          type: "message.dispatch",
          commandId: CommandId.make("guarded-queue"),
          threadId,
          messageId: MessageId.make("message:guarded-queue"),
          text: "queue this",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: creationSource === "web" ? "user" : "agent",
          creationSource,
        } as const;
        const rejected = yield* orchestrator.dispatch(command).pipe(Effect.flip);
        assert.equal(rejected.message, queueRefusal);
        assert.equal(userFacingDispatchErrorMessage(rejected), queueRefusal);
        const before = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(before.messages.some((message) => message.id === command.messageId));
        shouldRefuse = false;
        yield* orchestrator.dispatch(command);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.runs.find((run) => run.userMessageId === command.messageId)?.status,
          "queued",
        );
        assert.deepEqual(inputs, [
          { messageId: command.messageId, threadId, creationSource, reason: "dispatch" },
          { messageId: command.messageId, threadId, creationSource, reason: "dispatch" },
        ]);
      }).pipe(Effect.provide(layer.pipe(Layer.provide(hooks))));
    }),
);

it.effect.each(["refuse", "noop"] as const)(
  "beforeQueuedDelivery handles a provider-declined steer with %s",
  (mode) =>
    Effect.gen(function* () {
      const { cwd, started, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `fork-declined-${mode}`,
        false,
        true,
        Effect.void,
        true,
        undefined,
        (turn) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerDeclinedError({
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId: turn.providerTurnId,
            }),
          ),
      );
      const inputs: Array<Parameters<ForkHooks["Service"]["beforeQueuedDelivery"]>[0]> = [];
      const hooks =
        mode === "noop"
          ? ForkHooks.noop
          : Layer.succeed(ForkHooks, {
              agentWorkspace: ForkHooks.keepAgentWorktree,
              beforeAgentRun: ForkHooks.allowAgentRun,
              beforeQueuedDelivery: (input) =>
                Effect.suspend(() => {
                  inputs.push(input);
                  return Effect.fail(new ForkRefusal({ message: queueRefusal }));
                }),
              runtimeInstructions: () => Effect.undefined,
            });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const source = started[0]!;
        const senderThreadId = ThreadId.make("thread:sender");
        const target = yield* orchestrator.getThreadProjection(threadId);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-sender"),
          threadId: senderThreadId,
          projectId: target.thread.projectId,
          title: "Sender",
          modelSelection: runSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const senderMessageId = MessageId.make("message:sender");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-sender"),
          threadId: senderThreadId,
          messageId: senderMessageId,
          text: "Send a follow-up",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const messageId = MessageId.make("message:guarded-declined-steer");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("guarded-declined-steer"),
          threadId,
          messageId,
          text: "follow up",
          senderThreadId,
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: source.runId },
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queued = projection.runs.find((run) => run.userMessageId === messageId);
        if (mode === "noop") {
          assert.equal(queued?.status, "queued");
        } else {
          assert.isUndefined(queued);
          assert.equal(
            projection.turnItems.find(
              (item) => item.type === "user_message" && item.messageId === messageId,
            )?.status,
            "cancelled",
          );
          assert.isTrue(
            projection.turnItems.some(
              (item) => item.type === "system_notice" && item.message?.includes(queueRefusal),
            ),
          );
          const sender = yield* orchestrator.getThreadProjection(senderThreadId);
          const senderRun = sender.runs.find((run) => run.userMessageId === senderMessageId);
          assert.isDefined(senderRun);
          assert.isTrue(
            sender.visibleTurnItems.some(
              ({ item }) =>
                item.type === "system_notice" &&
                item.runId === senderRun?.id &&
                item.message?.includes(queueRefusal),
            ),
          );
          yield* worker.drain();
          assert.deepEqual(inputs, [
            { messageId, threadId, creationSource: "mcp", reason: "declinedSteer" },
          ]);
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const effects = yield* outbox.listByCommandId(CommandId.make("guarded-declined-steer"));
          assert.equal(
            effects.find((effect) => effect.request.type === "provider-turn.steer")?.status,
            "succeeded",
          );
        }
      }).pipe(Effect.provide(layer.pipe(Layer.provide(hooks))));
    }),
);

it.effect("promoting a queued MCP send preserves its retry notice boundary", () =>
  Effect.gen(function* () {
    const { started, layer, startFirstTurn } = yield* nextTurnSelectionHarness("promoted-mcp");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = yield* startFirstTurn;
      const messageId = MessageId.make("message:mcp");
      const notice = "Task complete.\n";
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue-mcp"),
        threadId,
        messageId,
        text: notice + "continue",
        mcpNoticeLength: notice.length,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
      const queued = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote-mcp"),
        threadId,
        queuedRunId: queued.runs.find((run) => run.userMessageId === messageId)!.id,
        targetRunId: started[0]!.runId,
      });
      const promoted = yield* orchestrator.getThreadProjection(threadId);
      const message = promoted.messages.find((item) => item.id === messageId)!;
      assert.equal(message.text.slice(message.mcpNoticeLength), "continue");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("force sends multiple queued messages and can force send a requeued message again", () =>
  Effect.gen(function* () {
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
      "multiple-promoted-messages",
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = yield* startFirstTurn;
      const queue = (text: string, commandId: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(commandId),
          threadId,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      const queuedAt = yield* DateTime.now;
      for (const text of ["one", "two", "remaining"]) yield* queue(text, `queue-${text}`);
      yield* TestClock.adjust("1 second");
      const promote = Effect.fn("test.promote")(function* (text: string, commandId: string) {
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const queued = projection.runs.find(
          (run) =>
            run.status === "queued" && run.userMessageId === MessageId.make(`message:${text}`),
        )!;
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make(commandId),
          threadId,
          queuedRunId: queued.id,
          targetRunId: started[0]!.runId,
        });
      });
      yield* promote("one", "promote-one");
      yield* promote("two", "promote-two");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two"]);

      // The completion-race fallback redispatches the same message into the queue.
      yield* queue("one", "requeue-one");
      const requeued = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        requeued.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === "message:one",
        )?.status,
        "pending",
      );
      yield* promote("one", "promote-one-again");
      yield* worker.drain();
      assert.deepEqual(steered, ["one", "two", "one"]);
      assert.lengthOf(started, 1);
      const final = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        final.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        [MessageId.make("message:remaining")],
      );
      for (const text of ["one", "two"]) {
        assert.deepEqual(
          final.messages.find((message) => message.id === `message:${text}`)?.createdAt,
          queuedAt,
        );
        const items = final.turnItems.filter(
          (item) => item.type === "user_message" && item.messageId === `message:${text}`,
        );
        assert.lengthOf(items, 1);
        assert.equal(items[0]?.status, "completed");
      }
    }).pipe(Effect.provide(layer));
  }),
);
