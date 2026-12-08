import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { ForkHooks } from "../ForkHooks.ts";
import { makeAgentWorkspace } from "../agentWorktrees/policy.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ProjectHandlers from "../../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";

import { clientLaunchHarness } from "../../mcp/toolkits/project/handlers.test-support.ts";

it.effect("agent worktree policy refuses explicit launches and uses root for defaults", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      defaultThreadEnvMode: "worktree",
      checkWorktreeBase: () => Effect.die("Must not validate a refused worktree"),
    });
    const settings = yield* ServerSettings.ServerSettingsService.pipe(
      Effect.flatMap(({ getSettings }) => getSettings),
      Effect.provide(dependencies),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (workspaceStrategy?: { type: "root" } | { type: "worktree"; baseRef: string }) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provide(dependencies),
          Effect.provideService(ForkHooks, {
            agentWorkspace: makeAgentWorkspace(
              Effect.succeed({
                ...settings,
                delegation: { ...settings.delegation, agentWorktrees: false },
              }),
            ),
            beforeAgentRun: ForkHooks.allowAgentRun,
            beforeQueuedDelivery: () => Effect.void,
            runtimeInstructions: () => Effect.undefined,
          }),
        );
    expect((yield* launch({ type: "worktree", baseRef: "main" })).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("git-repo"),
    });
    expect(launched).toEqual([]);
    yield* launch();
    yield* launch({ type: "root" });
    expect(launched.map(({ workspaceStrategy }) => workspaceStrategy)).toEqual([
      { type: "root" },
      { type: "root" },
    ]);
  }),
);

it.effect.each([
  {
    name: "replays an unchanged idle worktree launch after its base ref is gone",
    acceptedWorktree: true,
    hadMessage: false,
  },
  {
    name: "replays an accepted worktree launch after its base ref is gone",
    acceptedWorktree: true,
    hadMessage: true,
  },
  {
    name: "refuses a retry adding a first message and worktree to an idle root launch",
    acceptedWorktree: false,
    hadMessage: false,
  },
  {
    name: "refuses a retry changing an accepted root run to a worktree",
    acceptedWorktree: false,
    hadMessage: true,
  },
])("$name", ({ acceptedWorktree, hadMessage }) =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const base = { exists: true };

    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        base.exists || workspaceStrategy.type !== "worktree"
          ? Effect.void
          : Effect.fail(
              new ThreadLaunch.ThreadLaunchBaseRefError({
                projectId,
                projectTitle: "Client target",
                workspaceRoot: "/projects/client-target",
                baseRef: workspaceStrategy.baseRef,
              }),
            ),
    });
    const settings = yield* ServerSettings.ServerSettingsService.pipe(
      Effect.flatMap(({ getSettings }) => getSettings),
      Effect.provide(dependencies),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (worktree: boolean, message: boolean) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          clientRequestId: "fix-worktree",
          workspaceStrategy: worktree
            ? { type: "worktree", baseRef: "feature", startFromOrigin: false }
            : { type: "root" },
          ...(message ? { message: "Fix the bug" } : {}),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launch(acceptedWorktree, hadMessage)).at(-1)?.result).toMatchObject({
      projectId,
    });
    base.exists = false;
    const retry = (yield* launch(true, !acceptedWorktree || hadMessage).pipe(
      Effect.provideService(ForkHooks, {
        agentWorkspace: makeAgentWorkspace(
          Effect.succeed({
            ...settings,
            delegation: { ...settings.delegation, agentWorktrees: false },
          }),
        ),
        beforeAgentRun: ForkHooks.allowAgentRun,
        beforeQueuedDelivery: () => Effect.void,
        runtimeInstructions: () => Effect.undefined,
      }),
    )).at(-1)?.result;
    if (acceptedWorktree) {
      expect(retry).toMatchObject({ projectId });
      expect(launched.map((input) => input.threadId)).toEqual([
        launched[0]?.threadId,
        launched[0]?.threadId,
      ]);
    } else {
      expect(retry).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("git-repo"),
      });
      expect(launched.map(({ workspaceStrategy }) => workspaceStrategy)).toEqual([
        { type: "root" },
      ]);
    }
  }),
);
