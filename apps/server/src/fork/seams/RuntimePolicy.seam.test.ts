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
import { ForkHooks } from "../ForkHooks.ts";

const threadId = ThreadId.make("thread:fork-runtime-policy");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
const now = DateTime.makeUnsafe("2026-06-21T00:00:00.000Z");

const resolve = (hooks: Layer.Layer<ForkHooks>, excluded?: "sideChat" | "workflowStep") =>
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
        ...(excluded === undefined ? {} : { delegationProfile: "reviewer" }),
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
              return "Fork runtime instructions";
            }),
        }),
      );
      expect(result.instructions).toBe("Fork runtime instructions");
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

  it.effect(
    "omits instructions with the no-op layer",
    Effect.fnUntraced(function* () {
      expect(yield* resolve(ForkHooks.noop)).not.toHaveProperty("instructions");
    }),
  );
});
