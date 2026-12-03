import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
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

const threadId = ThreadId.make("thread:mcp-fork-seam");
const shell = liveThreadShell(threadId);
const projection = idleThreadProjection(shell);
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:mcp-fork-seam"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "mcp-fork-seam",
  thread: { threadId, providerInstanceId: shell.providerInstanceId, providerSessionId: "session" },
  client: undefined,
};

const service = OrchestratorMcpService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(SecureRandom.SecureRandom)({}),
      FileSystem.layerNoop({}),
      Path.layer,
      Layer.mock(ThreadManagementService)({
        getThreadRecords: () => Effect.succeed(projection),
        hasReceipt: () => Effect.succeed(false),
        replayDelegatedTask: () => Effect.succeedNone,
      }),
      Layer.mock(ThreadLaunchService)({}),
      Layer.mock(GitVcsDriver)({}),
      Layer.mock(ProviderRegistry)({}),
      Layer.mock(ProviderAdapterRegistryV2)({}),
      Layer.mock(ScheduledTaskService)({}),
      Layer.mock(ProjectService)({}),
      Layer.mock(SecretRequests)({}),
      ServerSettings.layerTest({}),
      Layer.mock(RemoteDelegation)({}),
    ),
  ),
);

it.effect("OrchestratorMcpService.delegateTask: refuse a worktree before starting a task", () =>
  Effect.gen(function* () {
    const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
    const refused = yield* mcp
      .delegateTask(scope, { task: "Review", isolation: "worktree", clientRequestId: "review" })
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
