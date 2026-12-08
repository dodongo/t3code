import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DelegationProfileName,
  EventId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as IdleBackgroundNudge from "../IdleBackgroundNudge.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CheckpointService from "../../orchestration-v2/CheckpointService.ts";
import { CheckpointStore } from "../../checkpointing/CheckpointStore.ts";
import * as CommandPolicy from "../../orchestration-v2/CommandPolicy.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../../orchestration-v2/ContextHandoffService.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProviderSwitchService from "../../orchestration-v2/ProviderSwitchService.ts";
import { RuntimePolicyV2 } from "../../orchestration-v2/RuntimePolicy.ts";
import * as ThreadForkService from "../../orchestration-v2/ThreadForkService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TaskFolderStore from "../../workspace/TaskFolderStore.ts";
import { WorkspaceFolders } from "../../workspace/WorkspaceFolders.ts";
import { CheckpointRollbackServiceV2 } from "../../orchestration-v2/CheckpointRollbackService.ts";
import * as EffectWorker from "../../orchestration-v2/EffectWorker.ts";
import { ProjectionMaintenanceV2 } from "../../orchestration-v2/ProjectionMaintenance.ts";
import {
  ProviderTurnControlError,
  ProviderTurnControlServiceV2,
} from "../../orchestration-v2/ProviderTurnControlService.ts";
import { ProviderTurnStartServiceV2 } from "../../orchestration-v2/ProviderTurnStartService.ts";
import { RunFinalizationService } from "../../orchestration-v2/RunFinalizationService.ts";
import { RuntimeRequestServiceV2 } from "../../orchestration-v2/RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ThreadTitleRegenerationService } from "../../orchestration-v2/ThreadTitleRegenerationService.ts";
import { isTimeLimitMessage } from "../DelegatedTaskTimeLimitReactor.ts";
import { ForkHooks, ForkRefusal, SteerQueueFallback } from "../ForkHooks.ts";
import { undeliveredSteerEvents } from "../undeliveredSteer.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Queue planning must not open a provider session"),
};

const orchestratorLayer = (hooks: Layer.Layer<ForkHooks>) => {
  const stores = Layer.mergeAll(
    CommandReceiptStore.layer,
    EffectOutbox.layer,
    ProjectStore.layer,
    TaskFolderStore.layer.pipe(Layer.provide(Layer.merge(FileSystem.layerNoop({}), Path.layer))),
    EventSink.layer.pipe(Layer.provide(Layer.merge(EventStore.layer, ProjectionStore.layer))),
    ProjectionStore.layer,
  ).pipe(Layer.provide(Digest.layerWebCrypto), Layer.provide(Sqlite.layerMemory));
  const dependencies = Layer.mergeAll(
    stores,
    ThreadCommandExecutor.layer,
    hooks,
    FileSystem.layerNoop({}),
    Path.layer,
    CommandPolicy.layer,
    ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer)),
    IdAllocator.layer,
    ThreadForkService.layer,
    ServerSettings.layerTest({}),
    CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(CheckpointStore)({}),
          Layer.mock(WorkspaceFolders)({}),
          FileSystem.layerNoop({}),
          Path.layer,
          Digest.layerWebCrypto,
          IdAllocator.layer,
        ),
      ),
    ),
    Layer.mock(ProviderAdapterRegistryV2)({ get: () => Effect.succeed(adapter) }),
    Layer.mock(ProviderSessionManagerV2)({ get: () => Effect.succeedNone }),
    Layer.mock(ProviderSwitchService.ProviderSwitchServiceV2)({}),
    Layer.mock(RuntimePolicyV2)({
      resolve: ({ thread }) =>
        Effect.succeed({
          cwd: "/project",
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
        }),
    }),
  );
  return Orchestrator.layer.pipe(Layer.provideMerge(dependencies));
};

const createThread = (orchestrator: Orchestrator.OrchestratorV2["Service"], threadId: ThreadId) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project:queue-seam"),
    title: "Queue seam",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: "/project",
    createdBy: "user",
    creationSource: "web",
  });

it.effect("OrchestratorV2.dispatch: a refused queue request can retry its command id", () => {
  const threadId = ThreadId.make("thread:queue-seam");
  const refusal = "Queue delivery refused by the fork";
  const calls: Array<Parameters<ForkHooks["Service"]["beforeQueuedDelivery"]>[0]> = [];
  const hooks = Layer.succeed(ForkHooks, {
    agentWorkspace: ForkHooks.keepAgentWorktree,
    beforeAgentRun: ForkHooks.allowAgentRun,
    runtimeInstructions: () => Effect.undefined,
    beforeQueuedDelivery: (input) =>
      Effect.suspend(() => {
        calls.push(input);
        return calls.length === 1
          ? Effect.fail(new ForkRefusal({ message: refusal }))
          : Effect.void;
      }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread(orchestrator, threadId);
    const first = {
      type: "message.dispatch",
      commandId: CommandId.make("queue-seam:first"),
      threadId,
      messageId: MessageId.make("queue-seam:message:first"),
      text: "First message",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    } as const;
    yield* projections.apply({
      type: "provider-thread.updated",
      id: EventId.make("queue-seam:provider-thread"),
      threadId,
      occurredAt: now,
      payload: {
        id: providerThreadId,
        driver: adapter.driver,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* projections.apply({
      type: "run.created",
      id: EventId.make("queue-seam:first-run"),
      threadId,
      occurredAt: now,
      payload: { ...source, threadId, userMessageId: first.messageId },
    });
    const queued = {
      ...first,
      commandId: CommandId.make("queue-seam:queued"),
      messageId: MessageId.make("queue-seam:message:queued"),
      dispatchMode: { type: "queue_after_active" },
    } as const;
    const error = yield* orchestrator.dispatch(queued).pipe(Effect.flip);
    assert.propertyVal(error, "retryableRefusal", refusal);
    assert.isTrue(Option.isNone(yield* receipts.getByCommandId(queued.commandId)));
    yield* orchestrator.dispatch(queued);
    const receipt = yield* receipts.getByCommandId(queued.commandId);
    assert.isTrue(Option.exists(receipt, ({ status }) => status === "accepted"));
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      projection.runs.find((run) => run.userMessageId === queued.messageId)?.status,
      "queued",
    );
    assert.deepEqual(calls, [
      { messageId: queued.messageId, threadId, creationSource: "web", reason: "dispatch" },
      { messageId: queued.messageId, threadId, creationSource: "web", reason: "dispatch" },
    ]);
  }).pipe(Effect.provide(orchestratorLayer(hooks)));
});

const now = DateTime.makeUnsafe("2026-01-01T00:00:00Z");
const providerThreadId = ProviderThreadId.make("provider-thread:steer-source");
const source: OrchestrationV2Run = {
  id: RunId.make("run:steer-source"),
  threadId: ThreadId.make("thread:steer-source"),
  ordinal: 1,
  providerInstanceId: modelSelection.instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make("message:original"),
  rootNodeId: NodeId.make("node:steer-source"),
  activeAttemptId: null,
  status: "running",
  requestedAt: now,
  startedAt: now,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
};
it.effect(
  "OrchestratorV2.dispatch: a deadline reminder cannot queue after its provider turn ends",
  () => {
    const hooks = Layer.succeed(ForkHooks, {
      agentWorkspace: ForkHooks.keepAgentWorktree,
      beforeAgentRun: ForkHooks.allowAgentRun,
      runtimeInstructions: () => Effect.undefined,
      steerOnly: isTimeLimitMessage,
      beforeQueuedDelivery: () => Effect.void,
    });
    return Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = source;
      yield* createThread(engine, threadId);
      yield* projections.apply({
        type: "run.created",
        id: EventId.make("time-limit:running-without-turn"),
        threadId,
        occurredAt: now,
        payload: source,
      });
      const messageId = MessageId.make("message:delegated-task-time-limit:task:75");
      const refusal = yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("time-limit:warning"),
          messageId,
          threadId,
          text: "Wrap up.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: source.id },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(Effect.flip);
      assert.propertyVal(refusal, "retryableRefusal", "This message requires an active turn.");
      const after = yield* engine.getThreadProjection(threadId);
      assert.isFalse(after.runs.some((run) => run.userMessageId === messageId));
      assert.isFalse(after.messages.some((message) => message.id === messageId));
    }).pipe(Effect.provide(orchestratorLayer(hooks)));
  },
);

it.effect.each(["idle", "new active run"] as const)(
  "IdleBackgroundNudge.run: dispatch with %s",
  (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = source;
      const at = yield* DateTime.now;
      yield* createThread(orchestrator, threadId);
      yield* projections.apply({
        type: "provider-thread.updated",
        id: EventId.make("idle-nudge:provider-thread"),
        threadId,
        occurredAt: at,
        payload: {
          id: providerThreadId,
          driver: adapter.driver,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
          pendingBackgroundTasks: [{ taskId: "build", kind: "background_task" }],
        },
      });
      yield* projections.apply({
        type: "run.created",
        id: EventId.make("idle-nudge:completed-run"),
        threadId,
        occurredAt: at,
        payload: {
          ...source,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
        },
      });
      const dispatched = yield* Deferred.make<
        void,
        Effect.Error<ReturnType<typeof orchestrator.dispatch>>
      >();
      yield* IdleBackgroundNudge.run(
        {
          streamDomainEvents: orchestrator.streamDomainEvents,
          dispatch: (command) =>
            Effect.gen(function* () {
              if (scenario === "new active run") {
                const now = yield* DateTime.now;
                yield* projections
                  .apply({
                    type: "run.created",
                    id: EventId.make("idle-nudge:racing-run"),
                    threadId,
                    occurredAt: now,
                    payload: {
                      ...source,
                      id: RunId.make("idle-nudge:racing-run"),
                      ordinal: 2,
                      status: "running",
                      requestedAt: now,
                      startedAt: now,
                      completedAt: null,
                    },
                  })
                  .pipe(Effect.orDie);
              }
              return yield* orchestrator.dispatch(command);
            }).pipe(
              Effect.onExit((exit) =>
                Deferred.done(
                  dispatched,
                  Exit.map(exit, () => undefined),
                ),
              ),
            ),
        },
        projections,
        (yield* ServerSettings.ServerSettingsService).getSettings,
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      if (scenario === "idle") yield* Deferred.await(dispatched);
      else {
        const error = yield* Deferred.await(dispatched).pipe(Effect.flip);
        assert.propertyVal(
          error,
          "retryableRefusal",
          "Idle checks cannot queue behind an active run.",
        );
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const prompt = projection.messages.find(
        ({ notification }) => notification?.summary === "Idle check",
      );
      if (scenario === "new active run") {
        assert.isUndefined(prompt);
        assert.isFalse(projection.runs.some(({ status }) => status === "queued"));
        return;
      }
      assert.isDefined(prompt);
      assert.equal(
        prompt.text,
        `Idle 10s, running: 1 task. Treat this check as a message from the user. Answer any user message you have not answered yet. Then do any work that doesn't wait on a running task. While a child runs, work with it: read what it changed since you last looked, check that against the user's words, and send it what you find, or tell it which part of its work you take and do that part. Ask the user anything you need. Reply only "…" when no child changed anything since you last looked and you have no other work.`,
      );
      assert.equal(
        projection.runs.find(({ userMessageId }) => userMessageId === prompt.id)?.status,
        "starting",
      );
    }).pipe(
      Effect.provide(
        orchestratorLayer(
          Layer.effect(
            ForkHooks,
            ForkHooks.use((hooks) =>
              Effect.succeed({
                ...hooks,
                beforeQueuedDelivery: IdleBackgroundNudge.beforeQueuedDelivery,
              }),
            ),
          ).pipe(Layer.provide(ForkHooks.noop)),
        ),
      ),
    ),
);

const message: OrchestrationV2ConversationMessage = {
  id: MessageId.make("message:steer"),
  threadId: source.threadId,
  runId: source.id,
  nodeId: source.rootNodeId,
  role: "user",
  senderThreadId: ThreadId.make("thread:sender"),
  text: "Follow up",
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "mcp",
  createdAt: now,
  updatedAt: now,
};

it.effect("OrchestrationEffectExecutorV2.execute: marks a declined steer fallback", () => {
  const providerTurnId = ProviderTurnId.make("provider-turn:steer-source");
  const dispatches: boolean[] = [];
  const refusal = "Blocked by fork";
  const hooks = Layer.succeed(ForkHooks, {
    agentWorkspace: ForkHooks.keepAgentWorktree,
    beforeAgentRun: ForkHooks.allowAgentRun,
    runtimeInstructions: () => Effect.undefined,
    beforeQueuedDelivery: (input) =>
      Effect.sync(() => {
        assert.equal(input.reason, "declinedSteer");
      }).pipe(Effect.andThen(Effect.fail(new ForkRefusal({ message: refusal })))),
  });
  const layer = EffectWorker.layerExecutor.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProviderTurnControlServiceV2)({
          steer: () =>
            Effect.fail(
              new ProviderTurnControlError({
                threadId: source.threadId,
                operation: "steer",
                providerTurnId,
                steerDeclined: true,
              }),
            ),
        }),
        Layer.unwrap(
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Layer.mock(ThreadManagementService)({
              getThreadRecords: orchestrator.getThreadRecords,
              dispatch: (command) =>
                Effect.gen(function* () {
                  dispatches.push(yield* SteerQueueFallback);
                  return yield* orchestrator.dispatch(command);
                }),
            });
          }),
        ),
        Layer.mock(ProviderSessionManagerV2)({}),
        Layer.mock(RunFinalizationService)({}),
        Layer.mock(CheckpointRollbackServiceV2)({}),
        Layer.mock(ProviderTurnStartServiceV2)({}),
        Layer.mock(RuntimeRequestServiceV2)({}),
        Layer.mock(ThreadTitleRegenerationService)({}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
        Layer.mock(ProjectionMaintenanceV2)({}),
        ServerSettings.layerTest({}),
      ),
    ),
  );
  return Effect.gen(function* () {
    const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    for (const run of [source, senderRun]) {
      yield* createThread(orchestrator, run.threadId);
      yield* projections.apply({
        type: "run.created",
        id: EventId.make(`create:${run.id}`),
        threadId: run.threadId,
        occurredAt: now,
        payload: run,
      });
    }
    yield* projections.apply({
      type: "message.updated",
      id: EventId.make("seed:steered-message"),
      threadId: source.threadId,
      occurredAt: now,
      payload: message,
    });
    yield* projections.apply({
      type: "turn-item.updated",
      id: EventId.make("seed:steered-item"),
      threadId: source.threadId,
      runId: source.id,
      occurredAt: now,
      payload: item,
    });
    const timestamp = DateTime.formatIso(now);
    yield* executor.execute({
      id: "effect:steer-fallback",
      commandId: CommandId.make("command:steer-fallback"),
      threadId: source.threadId,
      request: {
        type: "provider-turn.steer",
        providerThreadId,
        providerTurnId,
        providerSessionId: ProviderSessionId.make("session:steer-source"),
        messageId: message.id,
      },
      attemptCount: 1,
      status: "running",
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    });
    assert.deepEqual(dispatches, [true]);
    const target = yield* orchestrator.getThreadProjection(source.threadId);
    assert.equal(target.turnItems.find(({ id }) => id === item.id)?.status, "cancelled");
    const sender = yield* orchestrator.getThreadProjection(senderRun.threadId);
    const notice = sender.turnItems.find(
      (entry) => entry.type === "system_notice" && entry.title === "Message not delivered",
    );
    assert.equal(notice?.runId, senderRun.id);
    assert.equal(
      notice?.type === "system_notice" && notice.message,
      `The provider did not accept message ${message.id} to thread ${source.threadId}. ${refusal}`,
    );
  }).pipe(Effect.provide(layer.pipe(Layer.provideMerge(orchestratorLayer(hooks)))));
});

const senderRun = {
  ...source,
  threadId: ThreadId.make("thread:sender"),
  id: RunId.make("run:sender"),
};
const item: Extract<OrchestrationV2TurnItem, { type: "user_message" }> = {
  type: "user_message",
  id: TurnItemId.make("item:steer"),
  threadId: source.threadId,
  runId: source.id,
  nodeId: source.rootNodeId,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
  messageId: message.id,
  inputIntent: "steer",
  text: message.text,
  attachments: [],
  createdBy: "agent",
  creationSource: "mcp",
};

it.effect("OrchestratorV2.recoverDelegatedTasks: a refused unread steer is not requeued", () => {
  const calls: Array<Parameters<ForkHooks["Service"]["beforeQueuedDelivery"]>[0]> = [];
  const hooks = Layer.succeed(ForkHooks, {
    agentWorkspace: ForkHooks.keepAgentWorktree,
    beforeAgentRun: ForkHooks.allowAgentRun,
    runtimeInstructions: () => Effect.undefined,
    beforeQueuedDelivery: (input) =>
      Effect.sync(() => calls.push(input)).pipe(
        Effect.andThen(Effect.fail(new ForkRefusal({ message: "Recovery refused" }))),
      ),
  });
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { threadId } = source;
    yield* createThread(orchestrator, threadId);
    yield* projections.apply({
      type: "run.created",
      id: EventId.make("recovery:run"),
      threadId,
      occurredAt: now,
      payload: { ...source, status: "completed", completedAt: now },
    });
    yield* projections.apply({
      type: "message.updated",
      id: EventId.make("recovery:message"),
      threadId,
      occurredAt: now,
      payload: message,
    });
    yield* projections.apply({
      type: "turn-item.updated",
      id: EventId.make("recovery:item"),
      threadId,
      runId: source.id,
      occurredAt: now,
      payload: { ...item, status: "pending" },
    });
    yield* orchestrator.recoverDelegatedTasks;
    assert.deepEqual(calls, [
      { messageId: message.id, threadId, creationSource: "mcp", reason: "declinedSteer" },
    ]);
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      projection.runs.map(({ id, status }) => ({ id, status })),
      [{ id: source.id, status: "completed" }],
    );
    assert.equal(projection.turnItems.find(({ id }) => id === item.id)?.status, "cancelled");
  }).pipe(Effect.provide(orchestratorLayer(hooks)));
});

it.effect(
  "OrchestratorV2.refreshPersistentChildSelection: a locked reuse guard aborts configuration",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:persistent-child");
      const profileName = DelegationProfileName.make("reviewer");
      yield* createThread(orchestrator, source.threadId);
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const parent = yield* projections.getThread(source.threadId);
      yield* projections.apply({
        type: "thread.created",
        id: EventId.make("persistent:profile"),
        threadId,
        occurredAt: now,
        payload: { ...parent, id: threadId, delegationProfile: profileName },
      });
      yield* projections.apply({
        type: "run.created",
        id: EventId.make("persistent:parent-run"),
        threadId: source.threadId,
        occurredAt: now,
        payload: source,
      });
      const refusal = new ForkRefusal({ message: "Reuse refused" });
      const input = {
        parentThreadId: source.threadId,
        parentRun: source,
        profileName,
        validateSettings: Effect.void,
        command: {
          type: "provider.switch",
          commandId: CommandId.make("persistent:switch"),
          threadId,
          modelSelection: { ...modelSelection, model: "another-model" },
        },
        configure: () => Effect.die("A rejected reuse must not configure the child"),
      } as const;
      const error = yield* orchestrator
        .refreshPersistentChildSelection({
          ...input,
          beforeReuse: (shell) =>
            Effect.gen(function* () {
              assert.equal(shell.id, threadId);
              assert.deepEqual(shell.modelSelection, modelSelection);
              assert.sameMembers([...(yield* executor.activeKeys)], [source.threadId, threadId]);
              return yield* refusal;
            }),
        })
        .pipe(Effect.flip);
      assert.strictEqual(error, refusal);
      assert.deepEqual(yield* executor.activeKeys, []);
    }).pipe(Effect.provide(orchestratorLayer(ForkHooks.noop))),
);

it("undeliveredSteerEvents: cancels only the matching uncancelled message and notifies its runs", () => {
  const noticeId = (run: OrchestrationV2Run) => TurnItemId.make(`notice:${run.id}`);
  const input = { messageId: message.id, source, now, refusal: "Blocked by fork", noticeId };
  const [cancelled, ...notices] = undeliveredSteerEvents({
    ...input,
    turnItems: [item],
    senderRun,
  });
  assert.deepEqual(cancelled?.payload, {
    ...item,
    status: "cancelled",
    completedAt: now,
    updatedAt: now,
  });
  assert.deepEqual(
    notices.map(({ threadId, runId, payload }) => ({
      threadId,
      runId,
      id: payload.id,
      type: payload.type,
    })),
    [source, senderRun].map((run) => ({
      threadId: run.threadId,
      runId: run.id,
      id: noticeId(run),
      type: "system_notice" as const,
    })),
  );
  assert.propertyVal(notices[0]?.payload, "level", "error");
  assert.propertyVal(
    notices[1]?.payload,
    "message",
    `The provider did not accept message ${message.id} to thread ${source.threadId}. Blocked by fork`,
  );
  for (const turnItems of [
    [],
    [{ ...item, messageId: source.userMessageId }],
    [{ ...item, status: "cancelled" as const }],
  ]) {
    assert.deepEqual(
      undeliveredSteerEvents({ ...input, turnItems, senderRun: null }),
      notices.slice(0, 1),
    );
  }
});
