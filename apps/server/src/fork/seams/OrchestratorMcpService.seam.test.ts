import { freshDatabase } from "../../../testkit/FreshDatabase.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import {
  delegationUserMessage,
  delegationUserWords,
  mockDelegationTimeline,
} from "../../mcp/OrchestratorMcpService.test-support.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { RemoteDelegation } from "../../peer/RemoteDelegation.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { layerWithReadModel } from "../live.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { mockReadModel } from "../testkit/mock-read-model.ts";
import { layerServerConfig } from "./server-config.test-support.ts";

const threadId = ThreadId.make("thread:mcp-fork-seam");
const shell = liveThreadShell(threadId);
const projection = { ...idleThreadProjection(shell), messages: [delegationUserMessage(threadId)] };
const mockQuoteTimeline = mockDelegationTimeline(threadId);
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:mcp-fork-seam"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "mcp-fork-seam",
  thread: { threadId, providerInstanceId: shell.providerInstanceId, providerSessionId: "session" },
  client: undefined,
};

const serviceDependencies = Layer.mergeAll(
  freshDatabase,
  layerServerConfig,
  Digest.layerWebCrypto,
  SecureRandom.layerWebCrypto,
  FileSystem.layerNoop({}),
  Path.layer,
  Layer.mock(ThreadLaunchService)({}),
  Layer.mock(GitVcsDriver)({}),
  Layer.mock(ScheduledTaskService)({}),
  Layer.mock(ProjectService)({ getById: () => Effect.succeedNone }),
  Layer.mock(SecretRequests)({}),
  Layer.mock(RemoteDelegation)({}),
);
const service = OrchestratorMcpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      serviceDependencies,
      Layer.mock(ThreadManagementService)({
        ...mockQuoteTimeline,
        getThreadShell: () => Effect.succeed(null),
        getThreadRecords: () => Effect.succeed(projection),
        hasReceipt: () => Effect.succeed(false),
        replayDelegatedTask: () => Effect.succeedNone,
      }),
      Layer.mock(ProviderRegistry)({}),
      Layer.mock(ProviderAdapterRegistryV2)({}),
      ServerSettings.layerTest({}),
    ),
  ),
);

it.effect("OrchestratorMcpService.delegateTask: refuse a worktree before starting a task", () =>
  Effect.gen(function* () {
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const refused = yield* mcp
      .delegateTask(scope, {
        task: "Review",
        userWords: delegationUserWords,
        isolation: "worktree",
        clientRequestId: "review",
      })
      .pipe(Effect.flip);
    assert.equal(refused.code, "invalid_request");
    assert.equal(refused.message, "Worktree refused by fork");
  }).pipe(
    Effect.provide(
      service.pipe(
        Layer.provideMerge(
          Layer.succeed(ForkHooks, {
            agentWorkspace: (input) =>
              Effect.sync(() => {
                assert.deepEqual(input, { request: "explicit" });
              }).pipe(
                Effect.andThen(
                  Effect.fail(new ForkRefusal({ message: "Worktree refused by fork" })),
                ),
              ),
            beforeAgentRun: ForkHooks.allowAgentRun,
            beforeQueuedDelivery: () => Effect.void,
            runtimeInstructions: () => Effect.undefined,
          }),
        ),
      ),
    ),
  ),
);

it.effect("OrchestratorMcpService.delegateTask: production hooks enforce disabled worktrees", () =>
  Effect.gen(function* () {
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const refused = yield* mcp
      .delegateTask(scope, {
        task: "Review",
        userWords: delegationUserWords,
        isolation: "worktree",
        clientRequestId: "production-worktree-policy",
      })
      .pipe(Effect.flip);
    assert.equal(refused.code, "invalid_request");
    assert.match(refused.message, /T3 worktrees are off here/);
  }).pipe(
    Effect.provide(
      service.pipe(
        Layer.provideMerge(
          layerWithReadModel.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ForkReadModel, mockReadModel({ runs: [] })),
                ServerSettings.layerTest({ delegation: { agentWorktrees: false } }),
              ),
            ),
          ),
        ),
      ),
    ),
  ),
);

it.effect("OrchestratorMcpService.sendToThread: refuse an agent send before dispatch", () =>
  Effect.gen(function* () {
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const refused = yield* mcp
      .sendToThread(scope, { threadId, message: "Follow up", clientRequestId: "send" })
      .pipe(Effect.flip);
    assert.equal(refused.code, "invalid_request");
    assert.equal(refused.message, "Agent run refused by fork");
  }).pipe(
    Effect.provide(
      service.pipe(
        Layer.provide(
          Layer.succeed(ForkHooks, {
            agentWorkspace: ForkHooks.keepAgentWorktree,
            beforeAgentRun: (input) =>
              Effect.sync(() => {
                assert.deepEqual(input, {
                  kind: "send",
                  targetThreadId: threadId,
                  parentThreadId: null,
                });
              }).pipe(
                Effect.andThen(
                  Effect.fail(new ForkRefusal({ message: "Agent run refused by fork" })),
                ),
              ),
            beforeQueuedDelivery: () => Effect.void,
            runtimeInstructions: () => Effect.undefined,
          }),
        ),
      ),
    ),
  ),
);

it.effect(
  "OrchestratorMcpService.delegateTask: refuses persistent reuse but honors an accepted replay",
  () => {
    const childThreadId = ThreadId.make("thread:persistent-reviewer");
    const child = { ...liveThreadShell(childThreadId), delegationProfile: "reviewer" };
    const priorRequest = {
      task: "Review the diff",
      userWords: delegationUserWords,
      profile: "reviewer",
      clientRequestId: "accepted",
    };
    const acceptedCommandId = CommandId.make(
      `command:mcp:${scope.requestNamespace}:delegate-task:accepted`,
    );
    const parentNodeId = NodeId.make("node:parent");
    const now = shell.createdAt;
    const parentRun: OrchestrationV2Run = {
      id: RunId.make("run:parent"),
      threadId,
      ordinal: 1,
      providerInstanceId: shell.providerInstanceId,
      modelSelection: shell.modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make("message:parent"),
      rootNodeId: parentNodeId,
      activeAttemptId: null,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("pi"),
      driver: ProviderDriverKind.make("pi"),
      enabled: true,
      installed: true,
      version: "test",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const task: OrchestrationV2Subagent = {
      id: NodeId.make("task:accepted-review"),
      threadId,
      runId: parentRun.id,
      parentNodeId,
      origin: "app_owned",
      createdBy: "agent",
      driver: provider.driver,
      providerInstanceId: provider.instanceId,
      providerThreadId: null,
      childThreadId,
      nativeTaskRef: null,
      prompt: priorRequest.task,
      title: "Review",
      model: "gpt-5.4",
      status: "completed",
      result: "Reviewed",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      completionDelivery: { state: "acknowledged", observedByRunId: parentRun.id },
    };
    const parentProjection = { ...projection, runs: [parentRun], subagents: [task] };
    const childProjection = idleThreadProjection(child);
    const refusal = "Review-stop refused persistent reuse";
    const calls: Array<Parameters<ForkHooks["Service"]["beforeAgentRun"]>[0]> = [];
    const layer = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          serviceDependencies,
          Layer.mock(ThreadManagementService)({
            ...mockQuoteTimeline,
            getThreadRecords: (id) =>
              Effect.succeed(id === threadId ? parentProjection : childProjection),
            getThreadShell: (id) => Effect.succeed(id === threadId ? shell : child),
            listAppOwnedChildThreadIds: () => Effect.succeed([childThreadId]),
            replayDelegatedTask: ({ commandId }) =>
              Effect.succeed(
                commandId === acceptedCommandId
                  ? Option.some({
                      sequence: 1,
                      replayed: true,
                      storedEvents: [
                        {
                          sequence: 1,
                          commandId,
                          event: {
                            type: "subagent.updated",
                            id: EventId.make("event:accepted-review"),
                            threadId,
                            occurredAt: now,
                            payload: task,
                          },
                        },
                      ],
                    })
                  : Option.none(),
              ),
            refreshPersistentChildSelection: ({ beforeReuse }) =>
              (beforeReuse?.(child) ?? Effect.void).pipe(
                Effect.andThen(
                  Effect.sync(() => assert.fail("Persistent reuse reached the commit boundary")),
                ),
              ),
          }),
          Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([provider]) }),
          Layer.mock(ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([provider.instanceId]),
          }),
          ServerSettings.layerTest({
            providerInstances: { [provider.instanceId]: { driver: "pi", enabled: true } },
            delegation: {
              providerByVendor: { openai: provider.instanceId },
              profiles: {
                reviewer: {
                  checkout: "shared",
                  model: "openai:gpt-5.4",
                  persistent: true,
                  deniedSkills: [],
                },
              },
            },
          }),
          Layer.succeed(ForkHooks, {
            agentWorkspace: ForkHooks.keepAgentWorktree,
            beforeAgentRun: (input) =>
              Effect.sync(() => {
                calls.push(input);
              }).pipe(Effect.andThen(Effect.fail(new ForkRefusal({ message: refusal })))),
            beforeQueuedDelivery: () => Effect.void,
            runtimeInstructions: () => Effect.undefined,
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const rejected = yield* mcp
        .delegateTask(scope, { ...priorRequest, clientRequestId: "reuse" })
        .pipe(Effect.flip);
      assert.equal(rejected.message, refusal);
      const replayed = yield* mcp.delegateTask(scope, priorRequest);
      assert.equal(replayed.taskId, task.id);
      assert.equal(replayed.childThreadId, childThreadId);
      assert.deepEqual(calls, [
        {
          kind: "delegateReuse",
          targetThreadId: childThreadId,
          parentThreadId: threadId,
          profile: "reviewer",
        },
      ]);
    }).pipe(Effect.provide(layer));
  },
);
