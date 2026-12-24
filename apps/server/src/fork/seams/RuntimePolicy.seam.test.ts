import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "@effect/vitest";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import { ForkHooks, ForkRefusal } from "../ForkHooks.ts";

const threadId = ThreadId.make("thread:fork-runtime-policy");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const now = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");

const resolve = (
  hooks: Layer.Layer<ForkHooks>,
  excluded?: "sideChat" | "workflowStep",
  delegationProfile?: string,
  options?: {
    readonly agentEnvironment?: Layer.Layer<AgentSourceControlEnvironment.AgentSourceControlEnvironment>;
    readonly linkedTask?: boolean;
    readonly includeWorkspace?: boolean;
    readonly onWorkspaceLookup?: () => void;
  },
) =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    return yield* policy.resolve({
      modelSelection,
      ...(options?.includeWorkspace === undefined
        ? {}
        : { includeWorkspace: options.includeWorkspace }),
      thread: {
        id: threadId,
        ...(options?.linkedTask
          ? {
              delegatedFrom: {
                environmentId: EnvironmentId.make("remote"),
                threadId: ThreadId.make("parent"),
                title: "Parent",
              },
            }
          : {}),
        projectId: ProjectId.make("project:fork-runtime-policy"),
        title: "Runtime policy",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/project",
        activeProviderThreadId: null,
        ...(delegationProfile === undefined ? {} : { delegationProfile }),
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
          ...(excluded === undefined ? {} : { [excluded]: true }),
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
  }).pipe(
    Effect.provide(
      RuntimePolicy.layerFromProjectStore.pipe(
        Layer.provide(
          Layer.mergeAll(
            hooks,
            options?.agentEnvironment ?? AgentSourceControlEnvironment.layerNone,
            ServerSettings.layerTest({}),
            Layer.mock(ProjectStore.ProjectStoreV2)({}),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () =>
                Effect.sync(() => {
                  options?.onWorkspaceLookup?.();
                  return { folders: [], extraRoots: [] };
                }),
            }),
          ),
        ),
      ),
    ),
  );

describe("RuntimePolicyV2.resolve", () => {
  it.effect(
    "passes the thread to the fork and returns its instructions",
    Effect.fnUntraced(function* () {
      const result = yield* resolve(
        Layer.succeed(ForkHooks, {
          agentWorkspace: ForkHooks.keepAgentWorktree,
          beforeAgentRun: () => Effect.void,
          beforeQueuedDelivery: () => Effect.void,
          runtimeInstructions: (input) =>
            Effect.sync(() => {
              expect(input).toEqual({
                threadId,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
              });
              return { instructions: "Fork runtime instructions", mainOrchestrator: true as const };
            }),
        }),
      );
      expect(result.instructions).toBe("Fork runtime instructions");
      expect(result.mainOrchestrator).toBe(true);
      expect(result.mainProfile).toBe(true);
    }),
  );

  it.effect("marks listed main threads independently of instruction text", () =>
    Effect.gen(function* () {
      const hooks = Layer.mock(ForkHooks)({
        profileEnvironment: () => Effect.undefined,
        runtimeInstructions: () => Effect.undefined,
      });
      expect((yield* resolve(hooks)).mainProfile).toBe(true);
      expect((yield* resolve(hooks, undefined, "reviewer")).mainProfile).toBeUndefined();
      expect(
        (yield* resolve(hooks, undefined, undefined, { linkedTask: true })).mainProfile,
      ).toBeUndefined();
      for (const excluded of ["sideChat", "workflowStep"] as const) {
        expect((yield* resolve(hooks, excluded)).mainProfile).toBeUndefined();
      }
    }),
  );

  it.effect("passes linked task status and profile to the runtime hook", () =>
    Effect.gen(function* () {
      const hooks = Layer.mock(ForkHooks)({
        profileEnvironment: () => Effect.undefined,
        runtimeInstructions: ({ linkedTask, delegationProfile }) =>
          Effect.succeed({
            instructions: linkedTask && delegationProfile === "reviewer" ? "Review" : "Delegate",
          }),
      });
      const result = yield* resolve(hooks, undefined, "reviewer", { linkedTask: true });
      expect(result.instructions).toBe("Review");
    }),
  );

  it.effect.each(["sideChat", "workflowStep"] as const)(
    "passes profiled %s lineage to the hook",
    (excluded) =>
      Effect.gen(function* () {
        const hooks = Layer.succeed(ForkHooks, {
          agentWorkspace: ForkHooks.keepAgentWorktree,
          beforeAgentRun: () => Effect.void,
          beforeQueuedDelivery: () => Effect.void,
          runtimeInstructions: (input) =>
            Effect.sync(() => {
              expect(input.delegationProfile).toBe("reviewer");
              expect(input.lineage[excluded]).toBe(true);
              return undefined;
            }),
        });
        expect(yield* resolve(hooks, excluded, "reviewer")).not.toHaveProperty("instructions");
      }),
  );

  const environmentHooks = (environment: Readonly<Record<string, string>> | undefined) =>
    Layer.succeed(ForkHooks, {
      agentWorkspace: ForkHooks.keepAgentWorktree,
      beforeAgentRun: () => Effect.void,
      beforeQueuedDelivery: () => Effect.void,
      runtimeInstructions: () => Effect.undefined,
      profileEnvironment: (profile) =>
        Effect.sync(() => {
          expect(profile).toBe("coworker");
          return environment;
        }),
    });

  it.effect(
    "returns the profile's environment for a profiled thread",
    Effect.fnUntraced(function* () {
      const environment = { PI_SUBAGENT_PROFILE: "coworker", GIT_REPO_DELEGATE: "1" };
      const result = yield* resolve(environmentHooks(environment), undefined, "coworker");
      expect(result.profileEnvironment).toEqual(environment);
      expect(result.environment).toBeUndefined();
    }),
  );

  it.effect(
    "omits an empty or missing profile environment",
    Effect.fnUntraced(function* () {
      expect(yield* resolve(environmentHooks({}), undefined, "coworker")).not.toHaveProperty(
        "profileEnvironment",
      );
      expect(yield* resolve(environmentHooks(undefined), undefined, "coworker")).not.toHaveProperty(
        "profileEnvironment",
      );
    }),
  );

  it.effect(
    "keeps workspace variables redacted and applies profile overrides at the adapter",
    Effect.fnUntraced(function* () {
      const profileEnvironment = { PI_SUBAGENT_PROFILE: "coworker", SHARED: "profile-value" };
      const workspaceEnvironment = {
        GH_TOKEN: Redacted.make("workspace-token"),
        SHARED: Redacted.make("workspace-value"),
      };
      const checkouts: Array<string> = [];
      let workspaceLookups = 0;
      const options = {
        agentEnvironment: Layer.succeed(
          AgentSourceControlEnvironment.AgentSourceControlEnvironment,
          {
            forCheckout: (cwd) =>
              Effect.sync(() => {
                checkouts.push(cwd);
                return workspaceEnvironment;
              }),
          },
        ),
        onWorkspaceLookup: () => {
          workspaceLookups++;
        },
      };
      const hooks = environmentHooks(profileEnvironment);
      const checkpoint = yield* resolve(hooks, undefined, "coworker", {
        ...options,
        includeWorkspace: false,
      });
      expect(workspaceLookups).toBe(0);
      expect(checkouts).toEqual([]);
      expect(checkpoint.environment).toBeUndefined();
      expect(checkpoint.profileEnvironment).toEqual(profileEnvironment);
      expect(ProviderAdapter.runtimePolicyEnvironment(checkpoint)).toEqual(profileEnvironment);

      const turn = yield* resolve(hooks, undefined, "coworker", options);
      expect(workspaceLookups).toBe(1);
      expect(checkouts).toEqual(["/project"]);
      expect(turn.environment).toEqual(workspaceEnvironment);
      expect(turn.profileEnvironment).toEqual(profileEnvironment);
      expect(JSON.stringify(turn)).not.toContain("workspace-token");
      expect(JSON.stringify(turn)).not.toContain("workspace-value");
      expect(ProviderAdapter.runtimePolicyEnvironment(turn)).toEqual({
        GH_TOKEN: "workspace-token",
        PI_SUBAGENT_PROFILE: "coworker",
        SHARED: "profile-value",
      });
    }),
  );

  it.effect(
    "fails when the profile environment cannot load",
    Effect.fnUntraced(function* () {
      const error = yield* resolve(
        Layer.succeed(ForkHooks, {
          agentWorkspace: ForkHooks.keepAgentWorktree,
          beforeAgentRun: () => Effect.void,
          beforeQueuedDelivery: () => Effect.void,
          runtimeInstructions: () => Effect.undefined,
          profileEnvironment: () => Effect.fail(new ForkRefusal({ message: "settings broken" })),
        }),
        undefined,
        "coworker",
      ).pipe(Effect.flip);
      expect(error._tag).toBe("RuntimePolicyResolveError");
    }),
  );

  it.effect(
    "omits instructions with the no-op layer",
    Effect.fnUntraced(function* () {
      expect(yield* resolve(ForkHooks.noop)).not.toHaveProperty("instructions");
    }),
  );
});
