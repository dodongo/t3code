import { forwardedToolGuard, scheduledRunGuard } from "../mcp/agentToolGuards.ts";
import { agentWorkspace } from "../agentWorktrees/policy.ts";
import { ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ChatImageAttachment } from "@t3tools/contracts/chatAttachment";
import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import {
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
} from "../../orchestration-v2/Orchestrator.ts";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";

import {
  client,
  clientScope,
  declaredFailure,
  decodeScheduledTask,
  scheduledTask,
  scope,
} from "../../mcp/toolkits/core.test-support.ts";

it.effect(
  "checks coordinator sends, launches and scheduled runs against the actual destination",
  () => {
    const id = ThreadId.make("thread:linked");
    const shell = McpToolAccessTestkit.liveThreadShell(id);
    const delegatedFrom = { environmentId: scope.environmentId, threadId: id, title: "Parent" };
    return Effect.gen(function* () {
      const guard = yield* forwardedToolGuard;
      const send = (delegated: boolean) =>
        guard("t3_thread_send", { threadId: id }, scope.thread?.threadId, scope.environmentId, () =>
          Effect.succeed({ parentThreadId: null, ...(delegated ? { delegatedFrom } : {}) }),
        );
      yield* send(false);
      expect((yield* Effect.flip(send(true))).message).toContain("main-orchestrator");
      const launch = guard(
        "t3_thread_launch",
        { delegatedFrom },
        scope.thread?.threadId,
        scope.environmentId,
        () => Effect.die("No existing thread"),
      );
      expect((yield* Effect.flip(launch)).message).toContain("main-orchestrator");
      const run = yield* scheduledRunGuard;
      expect(
        (yield* Effect.flip(
          run({
            ...decodeScheduledTask(scheduledTask("task-full-access", "full-access")),
            threadId: id,
          }),
        )).message,
      ).toContain("main-orchestrator");
    }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provide(
        Layer.merge(
          Layer.mock(ForkHooks)({
            mainOrchestrator: Effect.succeed(scope.thread?.threadId),
            beforeAgentRun: ForkHooks.allowAgentRun,
            agentWorkspace: ForkHooks.keepAgentWorktree,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadRecords: () =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection({ ...shell, delegatedFrom }),
              ),
          }),
        ),
      ),
    );
  },
);

const threadToolkit = (
  threads: Layer.Layer<ThreadManagement.ThreadManagementService>,
  scheduler: Layer.Layer<ScheduledTaskService.ScheduledTaskService>,
) =>
  McpHttpServer.layerThreadToolkit.pipe(
    Layer.provide(ServerSettings.layerTest({})),
    Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(threads),
    Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(scheduler),
  );

it.effect.each([
  {
    name: "t3_queue",
    arguments: { action: "promote_to_steer", queuedRunId: "queued-run", targetRunId: "active-run" },
    kind: "queuePromote",
  },
  {
    name: "run_scheduled_task_now",
    arguments: { taskId: "task-full-access" },
    kind: "scheduledRunNow",
  },
] as const)("$name surfaces the fork refusal without dispatching", (entry) => {
  const threadId = ThreadId.make("fork-guarded-thread");
  const message = "The fork refused this run.";
  const caller = clientScope("full-access");
  const shell = McpToolAccessTestkit.liveThreadShell(threadId);
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: entry.name,
        arguments: { ...entry.arguments, ...(entry.kind === "queuePromote" ? { threadId } : {}) },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(ForkHooks, {
          agentWorkspace: ForkHooks.keepAgentWorktree,
          beforeAgentRun: (input) => {
            expect(input).toMatchObject({
              kind: entry.kind,
              targetThreadId: threadId,
              parentThreadId: null,
            });
            return Effect.fail(new ForkRefusal({ message }));
          },
          beforeQueuedDelivery: () => Effect.void,
          runtimeInstructions: () => Effect.undefined,
        }),
      );
    expect(declaredFailure(result)).toEqual({
      _tag: "OrchestratorMcpFailure",
      code: "invalid_request",
      message,
    });
  }).pipe(
    Effect.provide(
      threadToolkit(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(shell),
          getProjectThreadRecords: () =>
            Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell)),
          getThreadRecords: () => Effect.succeed(McpToolAccessTestkit.idleThreadProjection(shell)),
          dispatch: () => Effect.die("Dispatched after refusal"),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () =>
            Effect.succeed({
              tasks: [
                {
                  ...decodeScheduledTask(scheduledTask("task-full-access", "full-access")),
                  threadId: ThreadId.make("binding-before-rebind"),
                },
              ],
            }),
          runNow: (_input, check) =>
            (
              check?.({
                ...decodeScheduledTask(scheduledTask("task-full-access", "full-access")),
                threadId,
              }) ?? Effect.void
            ).pipe(Effect.andThen(Effect.die("Ran the schedule after refusal"))),
        }),
      ),
    ),
  );
});

it.effect.each(["race", "ui", "system", "agent"] as const)(
  "run_scheduled_task_now checks the dispatched %s task",
  (scenario) =>
    Effect.gen(function* () {
      const hooks = {
        agentWorkspace,
        beforeAgentRun: ForkHooks.allowAgentRun,
        beforeQueuedDelivery: () => Effect.void,
        runtimeInstructions: () => Effect.undefined,
      };
      const projectId = ProjectId.make("project-a");
      const threadId = ThreadId.make("scheduled-thread");
      const launches = yield* Ref.make<
        ThreadLaunchService.ThreadLaunchInput["workspaceStrategy"][]
      >([]);
      const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed({ projectId, deletedAt: null, archivedAt: null } as never),
        getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
      });
      yield* Effect.gen(function* () {
        const scheduler = yield* ScheduledTaskService.ScheduledTaskService;
        const sql = yield* SqlClient.SqlClient;
        const worktree = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;
        const input = {
          title: "Check the build",
          prompt: "Check the build",
          enabled: true,
          projectId,
          schedule: { type: "interval", everyMs: 3_600_000 },
          workspaceStrategy: worktree,
          runtimeMode: "full-access",
          interactionMode: "default",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          createdBy: scenario === "agent" || scenario === "system" ? scenario : "user",
          creationSource: "web",
          threadMode: "continue",
        } as const;
        const { task } = yield* scheduler.upsert({
          ...input,
          ...(scenario === "race" ? { threadId } : {}),
        });
        const result = yield* Effect.gen(function* () {
          const server = yield* McpServer.McpServer;
          return yield* server.callTool({
            name: "run_scheduled_task_now",
            arguments: { taskId: task.id },
          });
        }).pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            clientScope("full-access"),
          ),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(ForkHooks, hooks),
          Effect.provideService(ScheduledTaskService.ScheduledTaskService, {
            ...scheduler,
            list: () =>
              scheduler.list().pipe(
                Effect.tap(({ tasks }) => {
                  expect(tasks[0]?.threadId).toBe(scenario === "race" ? threadId : null);
                  return scenario === "race"
                    ? sql`UPDATE scheduled_tasks SET thread_id = NULL WHERE task_id = ${task.id}`.pipe(
                        Effect.asVoid,
                        Effect.orDie,
                      )
                    : Effect.void;
                }),
              ),
          }),
          Effect.provide(
            McpHttpServer.layerThreadToolkit.pipe(
              Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
              Layer.provide(NodeCrypto.layer),
              Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
              Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
              Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
              Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
              Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
              Layer.provide(threads),
            ),
          ),
        );
        const [current] = (yield* scheduler.list()).tasks;
        expect(current?.workspaceStrategy).toEqual(task.workspaceStrategy);
        if (scenario === "agent") {
          expect(result.isError).toBe(false);
          expect(result.structuredContent).toMatchObject({
            threadId,
            runCount: 1,
            lastRunStatus: "running",
          });
          expect(current?.lastRunInProgress).toBe(true);
          expect(yield* Ref.get(launches)).toEqual([{ type: "root" }]);
        } else {
          expect(declaredFailure(result)).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("git-repo"),
          });
          expect(yield* Ref.get(launches)).toEqual([]);
          expect(current).toMatchObject({
            threadId: null,
            runCount: task.runCount,
            lastRunStatus: task.lastRunStatus,
          });
          expect((yield* scheduler.runNow({ id: task.id })).threadId).toBe(threadId);
          expect(yield* Ref.get(launches)).toEqual([{ type: "root" }]);
        }
      }).pipe(
        Effect.provide(
          ScheduledTaskService.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ForkHooks, hooks),
                ManagedPolicy.layerTest(),
                threads,
                Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                  isNonGitProject: () => Effect.succeed(false),
                  launch: ({ workspaceStrategy }) =>
                    Ref.update(launches, (items) => [...items, workspaceStrategy]).pipe(
                      Effect.as({ threadId, resumed: false } as never),
                    ),
                }),
                Layer.mock(SecretRequests.SecretRequests)({}),
                Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                  namedProjectsRoot: "/projects",
                  isScratchProject: () => Effect.succeed(false),
                }),
                NodeCrypto.layer,
                Layer.succeed(Scheduler.Scheduler, { register: () => Effect.void }),
              ),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest({
            delegation: { providerByVendor: {}, profiles: {}, agentWorktrees: false },
          }),
        ),
      ),
    ),
);

const sendTargetId = ThreadId.make("send-target-thread");
const sendCommand = {
  commandId: CommandId.make("mcp-core-send"),
  commandType: "message.dispatch",
};

it.effect.each([
  {
    outcome: "says that the missing workspace could not be recreated",
    refusal: new ThreadManagement.ThreadManagementWorktreeRestoreError({
      threadId: sendTargetId,
      cause: new Error("The branch no longer exists."),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "thread_not_sendable",
      message:
        "Couldn't recreate the missing workspace of thread send-target-thread, so the message was not sent. The branch no longer exists.",
    },
  },
  {
    outcome: "passes on the text reason of an orchestrator rejection",
    refusal: new OrchestratorCommandRejectedError({
      ...sendCommand,
      cause: "Thread send-target-thread is deleted.",
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "Thread send-target-thread is deleted.",
    },
  },
  {
    outcome: "keeps an internal dispatch cause private",
    refusal: new OrchestratorDispatchError({
      ...sendCommand,
      cause: new Error("private-storage-path"),
    }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "orchestration_error",
      message: "The operation could not be completed.",
    },
  },
  {
    outcome: "returns a fork refusal without attempting to send",
    guard: true,
    refusal: new OrchestratorDispatchError({ ...sendCommand, cause: "unexpected dispatch" }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "invalid_request",
      message: "Attachment run refused",
    },
  },
  {
    outcome: "blocks the coordinator before sending to a child",
    guard: true,
    coordinator: true,
    refusal: new OrchestratorDispatchError({ ...sendCommand, cause: "unexpected dispatch" }),
    reply: {
      _tag: "OrchestratorMcpFailure",
      code: "invalid_request",
      message: expect.stringContaining("main-orchestrator"),
    },
  },
])("t3_thread_send_attachments $outcome", ({ refusal, reply, guard, coordinator }) => {
  const stored = ChatImageAttachment.make({
    type: "image",
    id: "owned-image",
    name: "original.png",
    mimeType: "image/png",
    sizeBytes: 12,
  });
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({
        name: "t3_thread_send_attachments",
        arguments: { threadId: sendTargetId, message: "See the file.", attachments: [stored] },
      })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(ForkHooks, {
          agentWorkspace: ForkHooks.keepAgentWorktree,
          mainOrchestrator: Effect.succeed(coordinator ? scope.thread?.threadId : undefined),
          beforeAgentRun: (input) => {
            if (coordinator) return Effect.die("Should have refused before dispatch");
            expect(input).toMatchObject({ kind: "attachmentSend", targetThreadId: sendTargetId });
            return guard ? Effect.fail(new ForkRefusal({ message: reply.message })) : Effect.void;
          },
          beforeQueuedDelivery: () => Effect.void,
          runtimeInstructions: () => Effect.undefined,
        }),
      );
    expect(declaredFailure(result)).toEqual(reply);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: () =>
              Effect.succeed({
                ...McpToolAccessTestkit.idleThreadProjection({
                  ...McpToolAccessTestkit.liveThreadShell(sendTargetId),
                  ...(coordinator
                    ? {
                        lineage: {
                          rootThreadId: scope.thread!.threadId,
                          relationshipToParent: "subagent" as const,
                          parentThreadId: scope.thread!.threadId,
                        },
                      }
                    : {}),
                }),
                messages: [{ attachments: [stored] }],
              } as never),
            sendToThread: () =>
              guard ? Effect.die("Dispatched after refusal") : Effect.fail(refusal),
          }),
        ),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-attachment-" })),
        Layer.provide(
          DocumentText.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  );
});

const rootId = ThreadId.make("delete-root");
const parentId = ThreadId.make("delete-parent");
const callerId = ThreadId.make("delete-caller");
const otherId = ThreadId.make("delete-other");

const deleteShell = (id: ThreadId, parent: ThreadId | null): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(id, id === callerId ? {} : { activeRunId: null }),
  lineage: {
    rootThreadId: rootId,
    parentThreadId: parent,
    relationshipToParent: parent === null ? null : "subagent",
  },
});
const deleteShells = new Map([
  [rootId, deleteShell(rootId, null)],
  [parentId, deleteShell(parentId, rootId)],
  [callerId, deleteShell(callerId, parentId)],
  [otherId, deleteShell(otherId, rootId)],
]);

const deleteThread = (threadId: ThreadId) => {
  const dispatched: Array<unknown> = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const result = yield* server
      .callTool({ name: "t3_thread_organize", arguments: { action: "delete", threadId } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          thread: { ...scope.thread!, threadId: callerId },
        }),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    return { result, dispatched };
  }).pipe(
    Effect.provide(
      threadToolkit(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) => Effect.succeed(deleteShells.get(id) ?? null),
          getProjectThreadRecords: ({ threadId }) =>
            Effect.succeed(McpToolAccessTestkit.idleThreadProjection(deleteShells.get(threadId)!)),
          getThreadRecords: (id) =>
            Effect.succeed(McpToolAccessTestkit.idleThreadProjection(deleteShells.get(id)!)),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1 } as never;
            }),
        }),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
      ),
    ),
  );
};

it.effect("t3_thread_organize deletes another thread", () =>
  Effect.gen(function* () {
    const { result, dispatched } = yield* deleteThread(otherId);
    expect(result.isError).toBe(false);
    expect(dispatched).toMatchObject([{ type: "thread.delete", threadId: otherId }]);
  }),
);

it.effect.each([callerId, parentId, rootId])(
  "t3_thread_organize refuses to delete the caller or its ancestor %s",
  (threadId) =>
    Effect.gen(function* () {
      const { result, dispatched } = yield* deleteThread(threadId);
      expect(declaredFailure(result)).toMatchObject({
        code: "invalid_request",
        message: "Cannot delete the calling thread or one of its ancestors.",
      });
      expect(dispatched).toEqual([]);
    }),
);
