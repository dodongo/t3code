import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../../orchestration-v2/RuntimePolicy.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import { ForkHooks, ForkRefusal } from "../ForkHooks.ts";

const threadId = ThreadId.make("thread:fork-runtime-policy");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const now = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");

const resolve = (
  hooks: Layer.Layer<ForkHooks>,
  excluded?: "sideChat" | "workflowStep",
  delegationProfile = excluded === undefined ? undefined : "reviewer",
) =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    return yield* policy.resolve({
      modelSelection,
      thread: {
        id: threadId,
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
            ServerSettings.layerTest({}),
            Layer.mock(ProjectStore.ProjectStoreV2)({}),
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              getInstance: () => Effect.undefined,
            }),
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({
              forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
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
        expect(yield* resolve(hooks, excluded)).not.toHaveProperty("instructions");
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
      expect(result.environment).toEqual(environment);
    }),
  );

  it.effect(
    "omits an empty or missing profile environment",
    Effect.fnUntraced(function* () {
      expect(yield* resolve(environmentHooks({}), undefined, "coworker")).not.toHaveProperty(
        "environment",
      );
      expect(yield* resolve(environmentHooks(undefined), undefined, "coworker")).not.toHaveProperty(
        "environment",
      );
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
