import * as Settings from "../../serverSettings.ts";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ThreadIssue from "../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as Project from "../../project/ProjectService.ts";
import * as Provider from "../../provider/ProviderRegistry.ts";
import * as WorkflowAgentThreads from "../../workflows/WorkflowAgentThreads.ts";
import { WorkflowAgents } from "../../workflows/WorkflowAgents.ts";
import { WorkflowForge } from "../../workflows/WorkflowForge.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { agentWorkspace } from "./policy.ts";
import { workflowWorkspace } from "./workflowWorkspace.ts";

const worktree = { type: "worktree", baseRef: "main" } as const;
const root = { type: "root", branch: "main" } as const;
const existing = { type: "existing_worktree", worktreePath: "/work/existing" } as const;

it.effect("passes through worktree requests with noop hooks", () =>
  Effect.gen(function* () {
    const resolveWorkspace = yield* workflowWorkspace.pipe(Effect.provide(ForkHooks.noop));
    expect(yield* resolveWorkspace(worktree)).toBe(worktree);
  }),
);

it.effect("checks worktree policy before launching a local or linked workflow agent", () =>
  Effect.gen(function* () {
    const hooks = Layer.effect(
      ForkHooks,
      Effect.gen(function* () {
        const noop = yield* ForkHooks;
        return { ...noop, agentWorkspace };
      }),
    ).pipe(Layer.provide(ForkHooks.noop));
    const launches: Array<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"]> = [];
    const turnId = RunId.make("turn");
    yield* Effect.gen(function* () {
      const agents = yield* WorkflowAgents;
      const start = (
        workspace: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"] | undefined,
        environment?: string,
      ) =>
        agents.start({
          key: "run/write/0",
          origin: { runId: "run", workflow: "fix", step: "write" },
          title: "fix: write",
          prompt: "Write the fix.",
          project: "project",
          model: { instanceId: "codex", model: "gpt-5" },
          environment,
          thread: undefined,
          outputSchema: undefined,
          launch: { workspace },
        });
      const refusal = yield* Effect.flip(agentWorkspace({ request: "explicit" }));
      expect((yield* Effect.flip(start(worktree))).reason).toBe(refusal.message);
      expect((yield* Effect.flip(start(existing))).reason).toBe(refusal.message);
      for (const strategy of [worktree, existing]) {
        expect((yield* Effect.flip(start(strategy, "linked"))).reason).toBe(refusal.message);
      }
      expect(launches).toEqual([]);
      for (const workspace of [root, undefined]) {
        expect((yield* start(workspace)).turnId).toBe(turnId);
      }
      yield* start(undefined, "linked");
      expect(launches).toEqual([root, { type: "root" }, { type: "root" }]);
    }).pipe(
      Effect.provide(
        WorkflowAgentThreads.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.mock(ThreadLaunch.ThreadLaunchService)({
                launch: ({ workspaceStrategy, initialMessage, threadId }) =>
                  Effect.sync(() => {
                    launches.push(workspaceStrategy);
                    return {
                      threadId,
                      projection: {
                        runs: [{ id: turnId, userMessageId: initialMessage?.messageId }],
                      },
                    } as never;
                  }),
              }),
              Layer.mock(Project.ProjectService)({
                getById: () => Effect.succeedSome({} as never),
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
              Layer.mock(ThreadIssue.ThreadIssueService)({}),
              Layer.mock(Provider.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
              Layer.mock(PeerLinks.PeerLinks)({ disabled: undefined }),
              Layer.mock(PeerMcpClient.PeerMcpClient)({
                call: (input) =>
                  Effect.sync(() => {
                    expect(input.tool).toBe("t3_thread_launch");
                    launches.push(
                      input.arguments
                        .workspaceStrategy as ThreadLaunch.ThreadLaunchInput["workspaceStrategy"],
                    );
                    return { threadId: "linked-thread", runId: turnId } as never;
                  }),
              }),
              Layer.mock(WorkflowForge)({ issues: {} as never, pullRequests: {} as never }),
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("local")),
              }),
              Settings.layerTest(),
              Digest.layerWebCrypto,
            ),
          ),
          Layer.provide(hooks),
        ),
      ),
    );
  }),
);
