import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as EffectOutbox from "./EffectOutbox.ts";
import { makeCodemodeTasks } from "../fork/mcp/codemodeTasks.ts";
import { makeStopBackgroundTask } from "../fork/orchestration/stopBackgroundTask.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  RunAttemptId,
  ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DelegationProfileName } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import { freshDatabase } from "../../testkit/FreshDatabase.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import {
  VERTEX_ERROR,
  VERTEX_ERROR_MESSAGE,
} from "../provider/acp/AntigravityTurnOutcome.test-support.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import * as ProviderTurnStartServiceTestkit from "../../testkit/ProviderTurnStartFixtures.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ForkReadModel } from "../fork/ReadModel.ts";
import { start as startTimeLimit } from "../fork/DelegatedTaskTimeLimitReactor.ts";
import { PROVIDER_STOP_REASON_SIGNAL } from "@t3tools/provider-core/server/subagentProjection";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
  Layer.provide(FetchHttpClient.layer),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");

const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by delegated completion tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.merge(
  ModelManifest.layerTest,
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  }),
);

const layerTest = Layer.mergeAll(
  RuntimeLayer.layerWithManualContinuations,
  RuntimeLayer.layerEventSink,
  CommandReceiptStore.layer,
  ProjectionStore.layer,
  ThreadCommandExecutor.layer,
  ForkReadModel.layer,
  EffectOutbox.layer,
).pipe(
  Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      readRepositoryIdentity: () => Effect.succeed(null),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
      refreshRepositoryIdentity: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(freshDatabase),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
  Layer.provide(FetchHttpClient.layer),
);

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* projects.create({
      commandId: CommandId.make(`command:seed-project:${input.threadId}`),
      projectId: input.projectId,
      title: "Delegated completion delivery",
      workspaceRoot: `/workspace/${input.projectId}`,
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted" | "running";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

it.effect.each([
  "owner",
  "wrong parent run",
  "running",
  "queued",
  "completed",
  "descendant",
  "owned grandchild",
  "reused grandchild",
  "mixed grandchildren",
] as const)("limits targeted subagent Stop to the original task: %s", (scenario) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:targeted-stop-parent");
    const projectId = ProjectId.make("project:targeted-stop");
    const parentRunId = RunId.make("run:targeted-stop-parent");
    const rootNodeId = NodeId.make("node:targeted-stop-root");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:targeted-stop-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "targeted-stop-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: scenario === "completed" ? "completed" : "running",
      now,
    });
    if (scenario === "running" || scenario === "queued" || scenario === "completed") {
      const unrelated = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:targeted-stop-unrelated"),
        ordinal: 2,
        status: scenario,
        now,
      });
      yield* eventSink.write({
        events: [
          scenario === "queued"
            ? {
                ...unrelated,
                payload: { ...unrelated.payload, startedAt: null, completedAt: null },
              }
            : unrelated,
        ],
      });
    }
    if (scenario === "descendant") {
      const { subagents } = yield* orchestrator.getThreadProjection(parentThreadId);
      const task = subagents.find((row) => row.id === child.taskId)!;
      const id = NodeId.make("node:targeted-stop-unrelated-descendant");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:targeted-stop-unrelated-descendant"),
            type: "subagent.updated",
            threadId: child.childThreadId,
            nodeId: id,
            occurredAt: now,
            payload: {
              ...task,
              id,
              threadId: child.childThreadId,
              runId: null,
              childThreadId: ThreadId.make("thread:unrelated-descendant"),
            },
          },
        ],
      });
    }
    const descendant =
      scenario === "owned grandchild" ||
      scenario === "reused grandchild" ||
      scenario === "mixed grandchildren"
        ? yield* seedRestartCancelledChild({
            parentThreadId: child.childThreadId,
            projectId,
            parentRunId: child.childRunId,
            rootNodeId: child.taskId,
            name: "targeted-stop-grandchild",
            completionWake: "always",
            continuationPending: false,
            runStatus: "running",
            now,
          })
        : undefined;
    const reusedDescendant =
      scenario === "mixed grandchildren"
        ? yield* seedRestartCancelledChild({
            parentThreadId: child.childThreadId,
            projectId,
            parentRunId: child.childRunId,
            rootNodeId: child.taskId,
            name: "targeted-stop-grandchild-reused",
            completionWake: "always",
            continuationPending: false,
            runStatus: "running",
            now,
          })
        : scenario === "reused grandchild"
          ? descendant
          : undefined;
    if (reusedDescendant) {
      yield* eventSink.write({
        events: [
          runEvent({
            threadId: reusedDescendant.childThreadId,
            runId: RunId.make("run:unrelated-grandchild-work"),
            ordinal: 2,
            status: "running",
            now,
          }),
        ],
      });
    }
    const commandId = CommandId.make("command:targeted-stop");
    const stop = makeStopBackgroundTask(yield* makeCodemodeTasks);
    const result = yield* Effect.result(
      stop(
        {
          kind: "subagent",
          threadId: parentThreadId,
          runId: scenario === "wrong parent run" ? RunId.make("run:stale-parent") : parentRunId,
          taskId: child.taskId,
        },
        orchestrator,
        Effect.succeed(commandId),
      ),
    );
    const stopped = scenario === "owner" || scenario === "owned grandchild";
    assert.equal(result._tag, stopped ? "Success" : "Failure");
    if (result._tag === "Failure")
      assert.equal(
        result.failure.reason,
        scenario === "wrong parent run" ? "not_running" : "stop_failed",
      );
    const stops = yield* Stream.runCollect(eventSink.readByCommandId({ commandId }));
    assert.equal(stops.length > 0, stopped);
    if (descendant) {
      const descendantStops = yield* Stream.runCollect(
        eventSink.readByCommandId({
          commandId: CommandId.make(`${commandId}:stop:${descendant.taskId}`),
        }),
      );
      assert.equal(descendantStops.length > 0, stopped, "earlier descendant Stop events");
    }
    if (scenario === "mixed grandchildren" && descendant && reusedDescendant) {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const childThread = yield* orchestrator.getThreadProjection(child.childThreadId);
      for (const id of [
        commandId,
        ...[descendant, reusedDescendant].map(({ taskId }) =>
          CommandId.make(`${commandId}:stop:${taskId}`),
        ),
      ]) {
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(id)));
      }
      for (const task of [
        parent.subagents.find(({ id }) => id === child.taskId),
        childThread.subagents.find(({ id }) => id === descendant.taskId),
        childThread.subagents.find(({ id }) => id === reusedDescendant.taskId),
      ]) {
        assert.equal(task?.status, "running");
        assert.isNull(task?.result);
        assert.isUndefined(task?.cancelledRunId);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each(["strong", "weak", "foreign reference", "workflow", "stale run"])(
  "limits Stop to the owning Claude native subagent: %s",
  (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:native-stop:${scenario}`);
      const runId = RunId.make(`run:native-stop:${scenario}`);
      const rootNodeId = NodeId.make("node:native-stop-root");
      const taskId = NodeId.make("node:native-stop-task");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make(`project:native-stop:${scenario}`),
        runId,
        rootNodeId,
        taskId,
        deliveryState: "disposed",
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const providerThread = projection.providerThreads.find(
        (thread) => thread.ownerNodeId === rootNodeId,
      );
      const task = projection.subagents.find((task) => task.id === taskId);
      assert.isDefined(providerThread);
      assert.isDefined(task);
      const claude = ProviderDriverKind.make("claudeAgent");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const providerSessionId = ProviderSessionId.make("session:native-stop-owner");
      const providerTurnId = ProviderTurnId.make("turn:native-stop-owner");
      const nativeTaskId = "claude-native-task-id";
      const base = { threadId, occurredAt: now, providerInstanceId };
      yield* projections.apply({
        ...base,
        type: "provider-thread.updated",
        id: EventId.make("event:native-stop-provider-thread"),
        payload: {
          ...providerThread,
          driver: claude,
          providerInstanceId,
          providerSessionId,
          nativeThreadRef: {
            driver: claude,
            nativeId: "claude-native-thread-id",
            strength: "strong",
          },
        },
      });
      yield* projections.apply({
        ...base,
        type: "provider-turn.updated",
        id: EventId.make("event:native-stop-provider-turn"),
        payload: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: rootNodeId,
          runAttemptId: RunAttemptId.make("attempt:native-stop-owner"),
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* projections.apply({
        ...base,
        type: "subagent.updated",
        id: EventId.make("event:native-stop-task"),
        runId,
        nodeId: taskId,
        payload: {
          ...task,
          origin: "provider_native",
          driver: claude,
          providerInstanceId,
          providerThreadId: providerThread.id,
          ...(scenario === "workflow" ? { workflow: { phases: [], agents: [] } } : {}),
          nativeTaskRef: {
            driver: scenario === "foreign reference" ? ProviderDriverKind.make("codex") : claude,
            nativeId: nativeTaskId,
            strength: scenario === "weak" ? "weak" : "strong",
          },
          status: "running",
          result: null,
          completedAt: null,
        },
      });

      const commandId = CommandId.make("command:native-stop");
      const stop = makeStopBackgroundTask(yield* makeCodemodeTasks);
      const result = yield* Effect.result(
        stop(
          {
            kind: "subagent",
            threadId,
            runId: scenario === "stale run" ? RunId.make("run:native-stop-stale") : runId,
            taskId,
          },
          orchestrator,
          Effect.succeed(commandId),
        ),
      );
      const effects = yield* outbox.listByCommandId(commandId);
      if (scenario === "strong") {
        assert.equal(result._tag, "Success");
        assert.deepEqual(
          effects.map(({ threadId, request }) => ({ threadId, request })),
          [
            {
              threadId,
              request: {
                type: "provider-turn.interrupt",
                providerSessionId,
                providerThreadId: providerThread.id,
                providerTurnId,
                subagent: { id: taskId, nativeTaskId },
              },
            },
          ],
        );
      } else {
        assert.equal(
          result._tag === "Failure" ? result.failure.reason : null,
          scenario === "stale run" ? "not_running" : "unsupported",
        );
        assert.isEmpty(effects);
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect.each(["initial", "wake", "restart", "manual", "follow-up"] as const)(
  "delegated task deadline and targeted Stop ownership: %s run",
  (kind) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make(`deadline-${kind}`);
      const parentRunId = RunId.make(`deadline-parent-run-${kind}`);
      const parentNodeId = NodeId.make(`deadline-parent-node-${kind}`);
      const grandchildId = NodeId.make("grandchild");
      const profile = DelegationProfileName.make("worker");
      yield* seedParentWithTerminalTask({
        threadId: parentId,
        projectId: ProjectId.make(`deadline-project-${kind}`),
        runId: parentRunId,
        rootNodeId: parentNodeId,
        taskId: grandchildId,
        deliveryState: "disposed",
        now,
      });
      yield* projections.apply({
        type: "node.updated",
        id: EventId.make(`deadline-parent-node-event-${kind}`),
        threadId: parentId,
        runId: parentRunId,
        nodeId: parentNodeId,
        occurredAt: now,
        payload: {
          id: parentNodeId,
          threadId: parentId,
          runId: parentRunId,
          parentNodeId: null,
          rootNodeId: parentNodeId,
          kind: "root_turn",
          status: "running",
          countsForRun: true,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make(`deadline-spawn-${kind}`),
        parentThreadId: parentId,
        parentRunId,
        parentNodeId,
        task: "Work within the time limit",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        delegationProfile: profile,
      });
      const task = (yield* orchestrator.getThreadProjection(parentId)).subagents.find(
        (task) => task.childThreadId !== null,
      )!;
      const childId = task.childThreadId!;
      const child = yield* orchestrator.getThreadProjection(childId);
      const initial = child.runs[0]!;
      assert.deepInclude(child.thread.forkedFrom, { type: "node", nodeId: task.id });
      assert.isUndefined(initial.delegatedTaskId);
      assert.equal(
        child.contextTransfers.find((transfer) => transfer.type === "subagent_spawn")?.targetRunId,
        initial.id,
      );
      const activeId = kind === "initial" ? initial.id : RunId.make(`deadline-${kind}-run`);
      const base = {
        threadId: childId,
        id: EventId.make(`deadline-event-${kind}`),
        occurredAt: now,
      };
      if (kind !== "initial") {
        yield* projections.apply({
          ...base,
          type: "run.updated",
          payload: {
            ...initial,
            status: kind === "restart" ? "cancelled" : "completed",
            completedAt: now,
          },
        });
      }
      const providerSessionId = ProviderSessionId.make(`deadline-session-${kind}`);
      const providerThread = child.providerThreads.find(
        (thread) => thread.id === initial.providerThreadId,
      )!;
      const activeAttemptId = RunAttemptId.make(`deadline-attempt-${kind}`);
      const rootNodeId = NodeId.make(`deadline-root-${kind}`);
      const messageId = MessageId.make(`deadline-message-${kind}`);
      yield* projections.apply({
        ...base,
        type: "run.updated",
        payload: {
          ...initial,
          id: activeId,
          ordinal: kind === "initial" ? initial.ordinal : initial.ordinal + 1,
          status: "running",
          startedAt: now,
          rootNodeId,
          activeAttemptId,
          ...(kind === "initial" ? {} : { userMessageId: messageId }),
          ...(kind === "follow-up" ? { delegatedTaskId: NodeId.make("follow-up") } : {}),
          ...(kind === "restart" ? { restartContinuationOfRunId: initial.id } : {}),
        },
      });
      if (kind === "wake" || kind === "manual") {
        yield* projections.apply({
          ...base,
          type: "message.updated",
          payload: {
            id: messageId,
            threadId: childId,
            runId: activeId,
            nodeId: rootNodeId,
            role: "user",
            text: kind === "wake" ? "Grandchild finished" : "Manual follow-up message",
            attachments: [],
            streaming: false,
            createdBy: kind === "wake" ? "agent" : "user",
            creationSource: kind === "wake" ? "server" : "web",
            createdAt: now,
            updatedAt: now,
            ...(kind === "wake"
              ? {
                  delegatedCompletion: {
                    parentRunId: initial.id,
                    generation: 1,
                    taskIds: [grandchildId],
                  },
                }
              : {}),
          },
        });
      }
      yield* projections.apply({
        ...base,
        type: "provider-thread.updated",
        payload: { ...providerThread, providerSessionId },
      });
      yield* projections.apply({
        ...base,
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`deadline-turn-${kind}`),
          providerThreadId: providerThread.id,
          nodeId: rootNodeId,
          runAttemptId: activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const attempts: Array<unknown> = [];
      yield* startTimeLimit().pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          dispatch: (command) => {
            if (command.type === "message.dispatch" && command.threadId === childId) {
              attempts.push({ messageId: command.messageId, dispatchMode: command.dispatchMode });
            }
            if (command.type === "run.interrupt" && command.threadId === childId) {
              attempts.push({ type: command.type, runId: command.runId, reason: command.reason });
            }
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
        }),
        Effect.provide(
          ServerSettings.layerTest({
            delegation: {
              profiles: {
                worker: {
                  model: "openai:worker",
                  checkout: "shared",
                  deniedSkills: [],
                  timeLimitMinutes: 1,
                },
              },
            },
          }),
        ),
      );
      const stops = kind === "initial" || kind === "wake" || kind === "restart";
      yield* TestClock.adjust("59 seconds");
      assert.isEmpty(attempts);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(
        attempts,
        stops ? [{ type: "run.interrupt", runId: activeId, reason: "time limit" }] : [],
      );
      const stop = makeStopBackgroundTask(yield* makeCodemodeTasks);
      const result = yield* Effect.result(
        stop(
          { kind: "subagent", threadId: parentId, runId: parentRunId, taskId: task.id },
          orchestrator,
          Effect.succeed(CommandId.make(`targeted-stop-${kind}`)),
        ),
      );
      assert.equal(result._tag, stops ? "Success" : "Failure");
      const after = yield* orchestrator.getThreadProjection(childId);
      assert.deepEqual(
        after.turnItems
          .filter((item) => item.type === "run_interrupt_request")
          .map((item) => item.runId),
        stops ? [activeId] : [],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "single",
  "superseded",
  "legacy",
  "cancel inherited",
  "restarted wake",
  "early wake",
  "historical report",
  "pruned turn item report",
  "pruned hook stop",
  "pruned interrupt result",
  "pruned error",
])("holds the current follow-up until owned grandchild work returns a report (%s)", (scenario) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`thread:followup-grandchild-parent-${scenario}`);
    const projectId = ProjectId.make(`project:followup-grandchild-${scenario}`);
    const parentRunId = RunId.make(`run:followup-grandchild-parent-${scenario}`);
    const rootNodeId = NodeId.make(`node:followup-grandchild-parent-${scenario}`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`node:followup-grandchild-seed-${scenario}`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: `followup-grandchild-child-${scenario}`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const notifications = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const takeWake = notifications.take.pipe(
      Effect.map(({ request, release, settle }) => {
        release();
        settle();
        return request;
      }),
    );
    let firstWake = yield* takeWake;
    while (firstWake.threadId !== parentThreadId) firstWake = yield* takeWake;
    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make(`command:ack:${child.taskId}`),
      parentThreadId,
      taskId: child.taskId,
      observedByRunId: parentRunId,
    });
    const ownerRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRunId,
    )!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:finish:${parentRunId}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...ownerRun, status: "completed", completedAt: now },
        },
      ],
    });
    assert.equal(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === child.taskId,
      )?.status,
      "completed",
    );

    const followupMessageId = MessageId.make(`message:followup-grandchild-send-${scenario}`);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "mcp",
      commandId: CommandId.make(`command:followup-grandchild-send-${scenario}`),
      threadId: child.childThreadId,
      senderThreadId: parentThreadId,
      messageId: followupMessageId,
      text: "Now delegate the next step.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
    });
    const followupRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
      (run) => run.userMessageId === followupMessageId,
    )!;
    assert.isDefined(followupRun.delegatedTaskId);
    const followupTaskId = followupRun.delegatedTaskId!;

    const grandchildId = NodeId.make(`node:followup-grandchild-grandchild-${scenario}`);
    const grandchild = {
      id: grandchildId,
      threadId: child.childThreadId,
      runId: followupRun.id,
      parentNodeId: NodeId.make(`node:followup-grandchild-child-root-${scenario}`),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId: modelSelection.instanceId,
      providerThreadId: null,
      childThreadId: ThreadId.make(`thread:followup-grandchild-grandchild-${scenario}`),
      nativeTaskRef: null,
      prompt: "Do the next step.",
      title: null,
      model: null,
      completionWake: "always" as const,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-grandchild-turn-ended-${scenario}`),
      events: [
        {
          id: EventId.make(`event:followup-grandchild-started-${scenario}`),
          type: "subagent.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          nodeId: grandchildId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: grandchild,
        },
        {
          id: EventId.make(`event:followup-grandchild-run-completed-${scenario}`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          occurredAt: now,
          payload: { ...followupRun, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;

    const waiting = yield* orchestrator.getThreadProjection(parentThreadId);
    const heldFollowup = waiting.subagents.find((task) => task.id === followupTaskId);
    assert.isNull(
      heldFollowup?.result ?? null,
      "the follow-up closed while the child's own subagent was still running",
    );
    assert.equal(heldFollowup?.status, "running");
    assert.equal(
      waiting.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
      ).length,
      1,
    );

    // Another turn in the child does not release the hold while the grandchild runs.
    for (const status of ["running", "completed"] as const) {
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-grandchild-user-${status}`),
        events: [
          runEvent({
            threadId: child.childThreadId,
            runId: RunId.make(`run:followup-grandchild-user-${scenario}`),
            ordinal: followupRun.ordinal + 1,
            status,
            now,
          }),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.isNull(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === followupTaskId,
        )?.result ?? null,
        `the follow-up closed while another child run was ${status}`,
      );
    }

    const preHandoffWake = scenario === "early wake" || scenario === "historical report";
    const wakeRunId = RunId.make(`run:followup-grandchild-wake-${scenario}`);
    const wakeRun = (status: "running" | "completed") =>
      runEvent({
        threadId: child.childThreadId,
        runId: wakeRunId,
        ordinal: followupRun.ordinal + 3,
        status,
        now,
      });
    const resultItem = (runId: RunId) => ({
      threadId: child.childThreadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      parentItemId: null,
      nativeItemRef: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      ordinal: 100,
    });
    const hookStopId = (runId: RunId) =>
      IdAllocator.derive.runSignalTurnItem({ runId, signal: PROVIDER_STOP_REASON_SIGNAL });
    const startWake = eventSink.write({
      commandId: reconcileCommandId(`followup-grandchild-settled-${scenario}`),
      events: [
        {
          id: EventId.make(`event:followup-grandchild-completed-${scenario}`),
          type: "subagent.updated",
          threadId: child.childThreadId,
          runId: followupRun.id,
          nodeId: grandchildId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...grandchild,
            status: "completed",
            result: "grandchild finished",
            completionDelivery: { state: "acknowledged", observedByRunId: wakeRunId },
            completedAt: now,
          },
        },
        {
          id: EventId.make(`event:followup-grandchild-wake-message-${scenario}`),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: wakeRunId,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:${wakeRunId}`),
            threadId: child.childThreadId,
            runId: wakeRunId,
            nodeId: null,
            role: "user",
            text: "Delegated task finished.",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: followupRun.id,
              generation: 1,
              taskIds: [grandchildId],
            },
            createdAt: now,
            updatedAt: now,
          },
        },
        ...(!preHandoffWake ? [wakeRun("running")] : []),
      ],
    });
    if (preHandoffWake) {
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-grandchild-early-wake-${scenario}`),
        events: [
          ...(scenario === "historical report"
            ? [
                {
                  id: EventId.make("event:historical-inherited-report"),
                  type: "message.updated" as const,
                  threadId: child.childThreadId,
                  runId: wakeRunId,
                  occurredAt: now,
                  payload: {
                    id: MessageId.make("message:historical-inherited-report"),
                    threadId: child.childThreadId,
                    runId: wakeRunId,
                    nodeId: null,
                    role: "assistant" as const,
                    text: "Historical report must not be borrowed.",
                    attachments: [],
                    streaming: false,
                    createdBy: "agent" as const,
                    creationSource: "server" as const,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make("event:historical-inherited-item"),
                  type: "turn-item.updated" as const,
                  threadId: child.childThreadId,
                  runId: wakeRunId,
                  occurredAt: now,
                  payload: {
                    ...resultItem(wakeRunId),
                    id: hookStopId(wakeRunId),
                    type: "system_notice" as const,
                    level: "warning" as const,
                    status: "completed" as const,
                    title: null,
                    message: "Historical item must not be borrowed.",
                  },
                },
              ]
            : []),
          wakeRun("running"),
        ],
      });
    }
    let currentTaskId = followupTaskId;
    if (scenario !== "single") {
      const messageId = MessageId.make(`message:followup-grandchild-newer-${scenario}`);
      let newer: OrchestrationV2Run;
      if (scenario === "legacy") {
        const legacyTaskId = NodeId.make("node:legacy-followup-newer");
        const legacyRun = runEvent({
          threadId: child.childThreadId,
          runId: RunId.make("run:legacy-followup-newer"),
          ordinal: followupRun.ordinal + 4,
          status: "running",
          userMessageId: messageId,
          now,
        });
        newer = { ...legacyRun.payload, delegatedTaskId: legacyTaskId };
        yield* eventSink.write({
          commandId: reconcileCommandId("legacy-followups-before-recovery"),
          events: [
            { ...legacyRun, payload: newer },
            {
              id: EventId.make("event:legacy-followup-task"),
              type: "subagent.updated",
              threadId: parentThreadId,
              nodeId: legacyTaskId,
              occurredAt: now,
              payload: { ...heldFollowup!, id: legacyTaskId },
            },
          ],
        });
        const legacy = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.sameMembers(
          legacy.subagents.filter((task) => task.result === null).map((task) => task.id),
          [followupTaskId, legacyTaskId],
        );
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
      } else {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:followup-grandchild-newer-${scenario}`),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId,
          text: "Consolidate the work.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        newer = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
      }
      currentTaskId = newer.delegatedTaskId!;
      if (preHandoffWake) assert.isAbove(newer.ordinal, wakeRun("running").payload.ordinal);
      const handover = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(
        handover.subagents.filter((task) => task.result === null).map((task) => task.id),
        [currentTaskId],
      );
      const old = handover.subagents.find((task) => task.id === followupTaskId);
      assert.equal(old?.status, "completed");
      assert.equal(old?.completionDelivery?.state, "disposed");
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-grandchild-newer-ended-${scenario}`),
        events: [
          {
            id: EventId.make(`event:followup-grandchild-newer-ended-${scenario}`),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: newer.id,
            occurredAt: now,
            payload: { ...newer, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.isTrue(
        yield* orchestrator.delegatedTaskResultPending(child.childThreadId, currentTaskId),
      );
    }

    if (scenario === "cancel inherited") {
      yield* orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: currentTaskId,
        command: {
          type: "thread.stop",
          threadId: child.childThreadId,
          commandId: CommandId.make("command:cancel-owned-grandchild"),
        },
        stopDescendants: (_dispatch, ids) =>
          Effect.gen(function* () {
            assert.deepEqual(ids, [grandchildId]);
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("event:owned-grandchild-cancelled"),
                  type: "subagent.updated",
                  threadId: child.childThreadId,
                  nodeId: grandchildId,
                  occurredAt: now,
                  payload: {
                    ...grandchild,
                    status: "interrupted",
                    result: "Stopped",
                    completedAt: now,
                    completionDelivery: { state: "disposed", observedByRunId: null },
                  },
                },
              ],
            });
          }),
      });
      const final = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(
        final.subagents.find((task) => task.id === currentTaskId)?.status,
        "interrupted",
      );
      assert.equal(
        final.subagents.find((task) => task.id === currentTaskId)?.completionDelivery?.state,
        "disposed",
      );
      return;
    }

    // The grandchild's completion wakes the child in a run without a delegatedTaskId.
    yield* startWake;
    yield* orchestrator.recoverDelegatedTasks;
    const waking = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === currentTaskId,
    );
    assert.isNull(waking?.result ?? null, "the follow-up closed before the child's wake ended");

    let reportRun: OrchestrationV2Run = wakeRun("completed").payload;
    if (scenario === "restarted wake") {
      yield* eventSink.write({
        commandId: reconcileCommandId("cut-inherited-wake"),
        events: [
          {
            ...wakeRun("completed"),
            id: EventId.make("event:cut-inherited-wake"),
            payload: { ...wakeRun("completed").payload, status: "cancelled" },
          },
        ],
      });
      const messageId = MessageId.make("message:resume-inherited-wake");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "server",
        commandId: CommandId.make("command:resume-inherited-wake"),
        threadId: child.childThreadId,
        restartContinuationOfRunId: wakeRunId,
        messageId,
        text: "Continue after restart.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const continued = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (run) => run.userMessageId === messageId,
      )!;
      assert.equal(continued.restartContinuationOfRunId, wakeRunId);
      assert.isUndefined(continued.delegatedTaskId);
      yield* eventSink.write({
        commandId: reconcileCommandId("inherited-wake-resumed"),
        events: [
          {
            ...wakeRun("running"),
            id: EventId.make("event:inherited-wake-resumed"),
            runId: continued.id,
            payload: { ...continued, status: "running", startedAt: now, completedAt: null },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const pending = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(
        pending.subagents.filter((task) => task.result === null).map((task) => task.id),
        [currentTaskId],
      );
      assert.notInclude(
        pending.runs.find((run) => run.id === parentRunId)?.delegatedCompletion?.delivery
          ?.taskIds ?? [],
        currentTaskId,
      );
      reportRun = { ...continued, status: "completed", startedAt: now, completedAt: now };
    }

    const reportCommand = reconcileCommandId(`followup-grandchild-wake-report-${scenario}`);
    const reportEventId = EventId.make(`event:followup-grandchild-wake-result-${scenario}`);
    const reportMessageId = MessageId.make(`message:followup-grandchild-wake-result-${scenario}`);
    const reply = "The grandchild finished the next step.";
    const stopNotice = "Stopped by the provider hook.";
    const interruptNotice = "The provider interrupted inherited work.";
    const failure = "The inherited provider run failed.";
    const expectedReport =
      scenario === "pruned error"
        ? failure
        : scenario === "pruned hook stop"
          ? `${reply}\n\n${stopNotice}`
          : scenario === "pruned interrupt result"
            ? `Child task ended with status interrupted.\n\n${interruptNotice}`
            : scenario === "historical report"
              ? "Child task completed without an assistant result."
              : reply;
    if (scenario === "pruned error") reportRun = { ...reportRun, status: "failed" };
    if (scenario === "pruned interrupt result") reportRun = { ...reportRun, status: "interrupted" };
    if (scenario !== "historical report") {
      const scope = {
        id: reportEventId,
        threadId: child.childThreadId,
        runId: reportRun.id,
        occurredAt: now,
      };
      const report = {
        threadId: child.childThreadId,
        runId: reportRun.id,
        nodeId: null,
        text: reply,
        streaming: false,
        updatedAt: now,
      };
      yield* eventSink.write({
        commandId: reportCommand,
        events: [
          ...(scenario === "pruned hook stop"
            ? [
                {
                  ...scope,
                  id: EventId.make("event:pruned-hook-reply"),
                  type: "message.updated" as const,
                  payload: {
                    ...report,
                    id: reportMessageId,
                    role: "assistant" as const,
                    attachments: [],
                    createdBy: "agent" as const,
                    creationSource: "server" as const,
                    createdAt: now,
                  },
                },
              ]
            : []),
          scenario === "pruned turn item report"
            ? {
                ...scope,
                type: "turn-item.updated",
                payload: {
                  ...resultItem(reportRun.id),
                  id: TurnItemId.make("item:pruned-inherited-result"),
                  type: "assistant_message",
                  messageId: reportMessageId,
                  status: "completed",
                  title: null,
                  text: reply,
                  streaming: false,
                },
              }
            : scenario === "pruned hook stop"
              ? {
                  ...scope,
                  type: "turn-item.updated",
                  payload: {
                    ...resultItem(reportRun.id),
                    id: hookStopId(reportRun.id),
                    type: "system_notice",
                    level: "warning",
                    status: "completed",
                    title: null,
                    message: stopNotice,
                  },
                }
              : scenario === "pruned interrupt result"
                ? {
                    ...scope,
                    type: "turn-item.updated",
                    payload: {
                      ...resultItem(reportRun.id),
                      id: IdAllocator.derive.runSignalTurnItem({
                        runId: reportRun.id,
                        signal: "interrupt-result",
                      }),
                      type: "run_interrupt_result",
                      status: "interrupted",
                      title: null,
                      message: interruptNotice,
                    },
                  }
                : scenario === "pruned error"
                  ? {
                      ...scope,
                      type: "turn-item.updated",
                      payload: {
                        ...resultItem(reportRun.id),
                        id: TurnItemId.make("item:pruned-inherited-error"),
                        type: "error",
                        status: "failed",
                        title: null,
                        failure: {
                          class: "usage_limit",
                          message: failure,
                          code: "usageLimitExceeded",
                          retryable: null,
                        },
                      },
                    }
                  : {
                      ...scope,
                      type: "message.updated",
                      payload: {
                        ...report,
                        id: reportMessageId,
                        role: "assistant",
                        attachments: [],
                        createdBy: "agent",
                        creationSource: "server",
                        createdAt: now,
                      },
                    },
        ],
      });
    }
    if (
      scenario === "early wake" ||
      scenario === "historical report" ||
      scenario.startsWith("pruned ")
    ) {
      yield* eventSink.write({
        events: [
          {
            ...wakeRun("running"),
            id: EventId.make(`event:prune-inherited-report:${scenario}`),
          },
        ],
      });
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* TestClock.adjust("2 days");
      yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("2 days");
      yield* maintenance.pruneEventStore();
      const historical = scenario === "historical report";
      const retained = yield* eventSink
        .readByCommandId({
          commandId: historical
            ? reconcileCommandId(`followup-grandchild-early-wake-${scenario}`)
            : reportCommand,
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              !historical ||
              event.id === "event:historical-inherited-report" ||
              event.id === "event:historical-inherited-item",
          ),
          Stream.runHead,
        );
      assert.isTrue(Option.isNone(retained));
    }
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-grandchild-wake-finished-${scenario}`),
      events: [{ ...wakeRun("completed"), runId: reportRun.id, payload: reportRun }],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
      (task) => task.id === currentTaskId,
    );
    assert.equal(settled?.status, "completed");
    assert.equal(settled?.result, expectedReport);
    const final = yield* orchestrator.getThreadProjection(parentThreadId);
    let wake = yield* takeWake;
    while (
      wake.threadId !== parentThreadId ||
      wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
    )
      wake = yield* takeWake;
    assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
    assert.deepEqual(
      final.runs.find((run) => run.id === parentRunId)?.delegatedCompletion?.delivery?.taskIds,
      [currentTaskId],
    );
    const delivery = final.runs.find((run) => run.id === parentRunId)!.delegatedCompletion!
      .delivery!;
    const dispatchWake = orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "agent",
      creationSource: "server",
      commandId: CommandId.make(`command:deliver-grandchild-wake:${scenario}`),
      threadId: parentThreadId,
      messageId: delivery.messageId,
      text: "",
      attachments: [],
      delegatedCompletion: {
        parentRunId,
        generation: delivery.generation,
        taskIds: delivery.taskIds,
      },
      dispatchMode: { type: "queue_after_active" },
    });
    yield* dispatchWake;
    yield* dispatchWake;
    const delivered = yield* orchestrator.getThreadProjection(parentThreadId);
    const wakeMessages = delivered.messages.filter((message) => message.id === delivery.messageId);
    assert.lengthOf(wakeMessages, 1);
    const wakeMessage = wakeMessages[0];
    const title = settled?.title == null ? "" : ` (${settled.title})`;
    assert.equal(
      wakeMessage?.text,
      `Delegated task${title} in child thread ${child.childThreadId} [completed]:\n${expectedReport}`,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "running",
  "ended before sync",
  "restart declined",
  "awaiting background work",
] as const)("settles a follow-up independently unless it is %s", (state) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make(`thread:followup-own-work-parent-${state}`);
    const projectId = ProjectId.make(`project:followup-own-work-${state}`);
    const parentRunId = RunId.make(`run:followup-own-work-parent-${state}`);
    const rootNodeId = NodeId.make(`node:followup-own-work-parent-${state}`);
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make(`node:followup-own-work-seed-${state}`),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: `followup-own-work-child-${state}`,
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const notifications = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const takeWake = notifications.take.pipe(
      Effect.map(({ request, release, settle }) => {
        release();
        settle();
        return request;
      }),
    );
    let firstWake = yield* takeWake;
    while (firstWake.threadId !== parentThreadId) firstWake = yield* takeWake;
    yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make(`command:ack:${child.taskId}`),
      parentThreadId,
      taskId: child.taskId,
      observedByRunId: parentRunId,
    });
    const ownerRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
      (run) => run.id === parentRunId,
    )!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`event:finish:${parentRunId}`),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          occurredAt: now,
          payload: { ...ownerRun, status: "completed", completedAt: now },
        },
      ],
    });
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const childProviderThread = {
      ...parent.providerThreads[0]!,
      id: ProviderThreadId.make(`provider-thread:followup-own-work-child-${state}`),
      appThreadId: child.childThreadId,
    };
    const awaited = (taskId: string) => ({
      taskId,
      kind: "command" as const,
      awaited: true as const,
    });
    const roster = (name: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
      id: EventId.make(`event:followup-own-work-roster-${name}-${state}`),
      type: "provider-thread.updated" as const,
      threadId: child.childThreadId,
      runId,
      driver,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: { ...childProviderThread, pendingBackgroundTasks: tasks.map(awaited) },
    });
    const settledTask = (taskId: NodeId, afterSequence: number) =>
      eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    const send = (name: string) =>
      Effect.gen(function* () {
        const messageId = MessageId.make(`message:followup-own-work-send-${name}-${state}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:followup-own-work-send-${name}-${state}`),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId,
          text: `Start build ${name} in the background and wait on it.`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
      });

    const runA = yield* send("a");
    const handoff = state === "awaiting background work";
    const finishEvents = (name: string, run: typeof runA) =>
      [
        ...(handoff ? [roster("a", run.id, ["a"])] : []),
        {
          id: EventId.make(`event:followup-own-work-${name}-answer-${state}`),
          type: "message.updated",
          threadId: child.childThreadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:followup-own-work-${name}-answer-${state}`),
            threadId: child.childThreadId,
            runId: run.id,
            nodeId: null,
            role: "assistant",
            text: `${name.toUpperCase()}-DONE`,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:followup-own-work-${name}-completed-${state}`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        },
      ] as const;
    if (state === "running" || state === "restart declined") {
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:followup-own-work-a-running-${state}`),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: runA.id,
            occurredAt: now,
            payload: { ...runA, status: "running", startedAt: now },
          },
        ],
      });
    } else {
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-own-work-a-ended-${state}`),
        events: [
          ...finishEvents("a", runA),
          ...(!handoff
            ? [
                runEvent({
                  threadId: child.childThreadId,
                  runId: RunId.make("run:followup-own-work-gap-blocker"),
                  ordinal: runA.ordinal + 1,
                  status: "running",
                  now,
                }),
              ]
            : []),
        ],
      });
      if (handoff) yield* orchestrator.recoverDelegatedTasks;
    }
    const beforeB = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.isNull(beforeB.subagents.find((task) => task.id === runA.delegatedTaskId)?.result);
    const runB = yield* send("b");
    if (!handoff) {
      const taskA = runA.delegatedTaskId!;
      const taskB = runB.delegatedTaskId!;
      assert.equal(runB.status, "queued");
      if (state === "running" || state === "restart declined") {
        const beforeFinish = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.isNull(beforeFinish.subagents.find((task) => task.id === taskA)?.result);
        if (state === "running") {
          yield* eventSink.write({ events: finishEvents("a", runA) });
        } else {
          yield* TestClock.adjust(1);
          const commandId = reconcileCommandId("followup-own-work-restart-declined");
          yield* eventSink.writeWithEffects({
            commandId,
            events: finishEvents("a", runA).map((event) =>
              event.type === "run.updated"
                ? {
                    ...event,
                    payload: {
                      ...event.payload,
                      restartCancelledBackgroundWork: [
                        { kind: "monitor", label: "Check CI", awaited: true },
                      ],
                    },
                  }
                : event,
            ),
            effects: [
              {
                id: `effect:restart-continuation:${runA.id}`,
                commandId,
                threadId: child.childThreadId,
                request: { type: "provider-runtime.continue", sourceRunId: runA.id },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTask(child.childThreadId, {
            sourceRunId: runA.id,
          });
        }
      }
      yield* orchestrator.recoverDelegatedTasks;
      const afterA = yield* orchestrator.getThreadProjection(parentThreadId);
      const completedA = afterA.subagents.find((task) => task.id === taskA);
      assert.include(completedA?.result ?? "", "A-DONE");
      assert.equal(completedA?.completionDelivery?.state, "claimed");
      assert.isNull(afterA.subagents.find((task) => task.id === taskB)?.result);
      let wake = yield* takeWake;
      while (
        wake.threadId !== parentThreadId ||
        wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
      )
        wake = yield* takeWake;
      assert.notEqual(
        wake.delegatedCompletion?.messageId,
        firstWake.delegatedCompletion?.messageId,
      );
      assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`command:ack:${taskA}`),
        parentThreadId,
        taskId: taskA,
        observedByRunId: parentRunId,
      });
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-own-work-b-running-${state}`),
        events: [
          {
            id: EventId.make(`event:followup-own-work-b-live-${state}`),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: runB.id,
            occurredAt: now,
            payload: { ...runB, status: "running", startedAt: now },
          },
        ],
      });
      const beforeBSettles = yield* eventSink.latestSequence();
      yield* eventSink.write({
        commandId: reconcileCommandId(`followup-own-work-b-ended-${state}`),
        events: finishEvents("b", runB),
      });
      yield* orchestrator.recoverDelegatedTasks;
      yield* settledTask(taskB, beforeBSettles);
      const afterB = yield* orchestrator.getThreadProjection(parentThreadId);
      const completedB = afterB.subagents.find((task) => task.id === taskB);
      assert.equal(completedB?.result, "B-DONE");
      assert.equal(completedB?.completionDelivery?.state, "claimed");
      let wakeB = yield* takeWake;
      while (
        wakeB.threadId !== parentThreadId ||
        wakeB.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId ||
        wakeB.delegatedCompletion?.messageId === wake.delegatedCompletion?.messageId
      )
        wakeB = yield* takeWake;
      assert.notEqual(wakeB.delegatedCompletion?.messageId, wake.delegatedCompletion?.messageId);
      assert.equal(wakeB.delegatedCompletion?.parentRunId, parentRunId);
      return;
    }
    assert.equal((yield* send("b")).id, runB.id);
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-own-work-b-started-${state}`),
      events: [
        {
          id: EventId.make(`event:followup-own-work-b-running-${state}`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: runB.id,
          occurredAt: now,
          payload: { ...runB, status: "running", startedAt: now },
        },
        roster("ab", runB.id, ["a", "b"]),
      ],
    });
    const taskA = runA.delegatedTaskId!;
    const taskB = runB.delegatedTaskId!;
    const handover = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(
      handover.subagents.filter((task) => task.result === null).map((task) => task.id),
      [taskB],
    );
    const old = handover.subagents.find((task) => task.id === taskA);
    assert.equal(old?.status, "completed");
    assert.equal(old?.result, "A-DONE");
    assert.equal(old?.completionDelivery?.state, "disposed");
    assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child.childThreadId, taskA));
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-own-work-b-ended-${state}`),
      events: [
        roster("a-remains", runB.id, ["a"]),
        {
          id: EventId.make(`event:followup-own-work-b-completed-${state}`),
          type: "run.updated",
          threadId: child.childThreadId,
          runId: runB.id,
          occurredAt: now,
          payload: { ...runB, status: "completed", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child.childThreadId, taskB));
    assert.isNull(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === taskB,
      )?.result,
    );

    const refused = yield* Effect.result(
      orchestrator.cancelDelegatedTask({
        parentThreadId,
        taskId: taskB,
        command: {
          type: "thread.stop",
          threadId: child.childThreadId,
          commandId: CommandId.make("command:cancel-inherited-background"),
        },
        stopDescendants: () => Effect.die("A refused cancel must not stop descendants"),
      }),
    );
    assert.equal(refused._tag, "Failure");
    assert.isTrue(
      yield* orchestrator.delegatedTaskResultPending(child.childThreadId, taskB, {
        workOnly: true,
      }),
    );

    const beforeSettle = yield* eventSink.latestSequence();
    yield* eventSink.write({
      commandId: reconcileCommandId(`followup-own-work-a-settled-${state}`),
      events: [roster("empty", runB.id, [])],
    });
    yield* settledTask(taskB, beforeSettle);
    yield* orchestrator.recoverDelegatedTasks;
    const final = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.equal(final.subagents.find((task) => task.id === taskB)?.status, "completed");
    assert.deepEqual(
      final.subagents.find((task) => task.id === taskA),
      old,
    );
    let wake = yield* takeWake;
    while (
      wake.threadId !== parentThreadId ||
      wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
    )
      wake = yield* takeWake;
    assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
    assert.deepEqual(
      final.runs.find((run) => run.id === parentRunId)?.delegatedCompletion?.delivery?.taskIds,
      [taskB],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["untagged", "settled", "open"] as const)(
  "delivers a child's usage-limit auto-resume with a %s source task",
  (source) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make(`thread:limit-resume-parent-${source}`);
      const projectId = ProjectId.make(`project:limit-resume-${source}`);
      const parentRunId = RunId.make(`run:limit-resume-parent-${source}`);
      const rootNodeId = NodeId.make(`node:limit-resume-parent-${source}`);
      yield* seedParentWithTerminalTask({
        threadId: parentThreadId,
        projectId,
        runId: parentRunId,
        rootNodeId,
        taskId: NodeId.make(`node:limit-resume-seed-${source}`),
        deliveryState: "acknowledged",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId,
        projectId,
        parentRunId,
        rootNodeId,
        name: `limit-resume-child-${source}`,
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      let childRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
      if (source !== "untagged") {
        yield* orchestrator.recoverDelegatedTask(child.childThreadId, {
          sourceRunId: childRun.id,
        });
        const messageId = MessageId.make(`message:limit-resume-source-${source}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: CommandId.make(`command:limit-resume-source-${source}`),
          threadId: child.childThreadId,
          senderThreadId: parentThreadId,
          messageId,
          text: "Do the next delegated task.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        childRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
          (run) => run.userMessageId === messageId,
        )!;
        assert.isDefined(childRun.delegatedTaskId);
      }
      const failureCommandId = reconcileCommandId(`limit-resume-child-limited-${source}`);
      yield* eventSink.writeWithEffects({
        commandId: failureCommandId,
        effects:
          source === "open"
            ? [
                {
                  id: `effect:restart-continuation:${childRun.id}`,
                  commandId: failureCommandId,
                  threadId: child.childThreadId,
                  request: { type: "provider-runtime.continue", sourceRunId: childRun.id },
                },
              ]
            : [],
        events: [
          {
            id: EventId.make(`event:limit-resume-child-failed-${source}`),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "failed", completedAt: now },
          },
          {
            id: EventId.make(`event:limit-resume-child-error-${source}`),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            occurredAt: now,
            payload: {
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              id: TurnItemId.make(`turn-item:limit-resume-child-error-${source}`),
              type: "error",
              threadId: child.childThreadId,
              runId: childRun.id,
              nodeId: childRun.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Usage limit reached",
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
              },
            },
          },
        ],
      });
      if (source !== "open")
        yield* orchestrator.recoverDelegatedTask(child.childThreadId, {
          sourceRunId: childRun.id,
        });
      if (source !== "untagged") {
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === childRun.delegatedTaskId,
        );
        if (source === "open") assert.isNull(task?.result);
        else assert.equal(task?.status, "failed");
      }
      const childShell = Effect.map(orchestrator.getShellSnapshot(), (snapshot) =>
        snapshot.threads.find((thread) => thread.id === child.childThreadId),
      );
      const arm = limitRecoveryCommand((yield* childShell)!, true, DateTime.toEpochMillis(now));
      assert(arm?.type === "thread.metadata.update" && arm.limitRecovery != null);
      yield* orchestrator.autoArmLimitRecovery({
        commandId: arm.commandId,
        threadId: arm.threadId,
        limitRecovery: arm.limitRecovery,
      });
      yield* TestClock.adjust("1 minute");
      const resume = limitRecoveryCommand(
        (yield* childShell)!,
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      assert(resume?.type === "message.dispatch");
      yield* orchestrator.dispatch(resume);

      const resumed = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (run) => run.userMessageId === resume.messageId,
      );
      assert(resumed?.delegatedTaskId !== undefined);
      if (source === "open") assert.equal(resumed.delegatedTaskId, childRun.delegatedTaskId);
      else assert.notEqual(resumed.delegatedTaskId, childRun.delegatedTaskId);
      const followup = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (task) => task.id === resumed?.delegatedTaskId,
      );
      assert.equal(followup?.childThreadId, child.childThreadId);
      assert.isNull(followup?.result);
      yield* eventSink.write({
        commandId: reconcileCommandId(`limit-resume-ended-${source}`),
        events: [
          {
            id: EventId.make(`event:limit-resume-ended-${source}`),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: resumed.id,
            occurredAt: now,
            payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTask(child.childThreadId, {
        sourceRunId: childRun.id,
      });
      const finished = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.isTrue(
        finished.contextTransfers.some(
          (transfer) =>
            transfer.type === "subagent_result" && transfer.sourcePoint.runId === resumed.id,
        ),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a wake joins the older open follow-up once the latest one closes", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const parentThreadId = ThreadId.make("thread:wake-join-parent");
    const projectId = ProjectId.make("project:wake-join");
    const parentRunId = RunId.make("run:wake-join-parent");
    const rootNodeId = NodeId.make("node:wake-join-parent");
    yield* seedParentWithTerminalTask({
      threadId: parentThreadId,
      projectId,
      runId: parentRunId,
      rootNodeId,
      taskId: NodeId.make("node:wake-join-seed"),
      deliveryState: "acknowledged",
      now,
    });
    const child = yield* seedRestartCancelledChild({
      parentThreadId,
      projectId,
      parentRunId,
      rootNodeId,
      name: "wake-join-child",
      completionWake: "always",
      continuationPending: false,
      runStatus: "completed",
      now,
    });
    yield* orchestrator.recoverDelegatedTasks;
    const tasks = orchestrator
      .getThreadProjection(parentThreadId)
      .pipe(
        Effect.map(({ subagents }) =>
          subagents.filter((task) => task.childThreadId === child.childThreadId),
        ),
      );
    const send = Effect.fnUntraced(function* (name: string, sender: "user" | "wake") {
      const messageId = MessageId.make(`message:wake-join-${name}`);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:wake-join-${name}`),
        threadId: child.childThreadId,
        messageId,
        text: name,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        ...(sender === "user"
          ? { createdBy: "user", creationSource: "web" }
          : {
              createdBy: "agent",
              creationSource: "server",
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "Command finished",
              },
            }),
      });
      return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (run) => run.userMessageId === messageId,
      )?.delegatedTaskId;
    });
    const older = yield* send("older", "user");
    const latest = yield* send("latest", "user");
    assert.isDefined(older);
    assert.isDefined(latest);
    assert.notEqual(older, latest);
    const closing = (yield* tasks).find((task) => task.id === latest)!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:wake-join-close-latest"),
          type: "subagent.updated",
          threadId: parentThreadId,
          occurredAt: now,
          payload: { ...closing, status: "completed", result: "Done", completedAt: now },
        },
      ],
    });
    const count = (yield* tasks).length;
    assert.equal(yield* send("wake", "wake"), older);
    assert.lengthOf(yield* tasks, count);
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("fork review completion", (it) => {
  it.effect("delivers an upstream provider failure without counting it as a review round", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const reviews = yield* ForkReadModel;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:failed-hold-parent");
      const projectId = ProjectId.make("project:failed-hold-parent");
      const runId = RunId.make("run:failed-hold-parent");
      const rootNodeId = NodeId.make("node:failed-hold-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:failed-hold-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "failed-hold-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      const activeRun = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:2"),
        ordinal: 2,
        status: "running",
        now,
      });
      const queued = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:3"),
        ordinal: 3,
        status: "queued",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:resumed"),
        events: [
          activeRun,
          { ...queued, payload: { ...queued.payload, startedAt: null, completedAt: null } },
        ],
      });
      const afterSequence = yield* eventSink.latestSequence();
      const errorItemId = TurnItemId.make("turn-item:failed-hold-child:error");
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:failed"),
        events: [
          {
            id: EventId.make("event:failed-hold-child:assistant-warning"),
            type: "message.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            occurredAt: now,
            payload: {
              id: MessageId.make("message:failed-hold-child:assistant-warning"),
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              role: "assistant",
              text: `⚠ ${VERTEX_ERROR}`,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:failed-hold-child:error"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              id: errorItemId,
              type: "error",
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Provider failure",
              failure: {
                class: "provider_error",
                message: VERTEX_ERROR_MESSAGE,
                code: "500 Internal Server Error",
                retryable: true,
              },
            },
          },
          {
            ...activeRun,
            id: EventId.make("event:failed-hold-child:failed"),
            payload: { ...activeRun.payload, status: "failed", completedAt: now },
          },
        ],
      });

      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" && stored.event.payload.id === child.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const recovered = yield* orchestrator.getThreadProjection(threadId);
      const task = recovered.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "failed");
      assert.equal(task?.result, VERTEX_ERROR_MESSAGE);
      const delivery = recovered.runs.find((run) => run.id === runId)?.delegatedCompletion
        ?.delivery;
      assert(delivery !== null && delivery !== undefined);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:failed-hold-child:delivery"),
        threadId,
        messageId: delivery.messageId,
        text: "Delegated task finished.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: runId,
          generation: delivery.generation,
          taskIds: [child.taskId],
        },
      });
      const delivered = yield* orchestrator.getThreadProjection(threadId);
      const wakeText = delivered.messages.find(
        (message) => message.id === delivery.messageId,
      )?.text;
      assert.include(wakeText, "[failed]");
      assert.include(wakeText, VERTEX_ERROR_MESSAGE);
      assert.deepEqual(yield* reviews.completedReviewRuns(child.childThreadId, 1), []);
      const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.deepEqual(
        childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
        [
          ["cancelled", false],
          ["failed", false],
          ["queued", true],
        ],
      );
    }),
  );
});
