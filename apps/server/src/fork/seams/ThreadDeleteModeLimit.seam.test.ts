import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for deletes"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-delete-mode-limit" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;
const projectId = ProjectId.make("project:thread-delete-mode-limit");

it.layer(layerTest)("thread delete under a dispatch mode limit", (it) => {
  it.effect("refuses to delete a parent whose subagent runs above the limit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("thread:delete-limit-parent");
      const childId = ThreadId.make("thread:delete-limit-child");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${parentId}`),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection: { instanceId, model: "gpt-5" },
        ...supervised,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* projections.apply({
        id: EventId.make(`event:${childId}:created`),
        type: "thread.created",
        threadId: childId,
        occurredAt: now,
        payload: {
          createdBy: "agent",
          creationSource: "mcp",
          id: childId,
          projectId,
          title: "Raised subagent",
          providerInstanceId: instanceId,
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: parentId,
            relationshipToParent: "subagent",
            rootThreadId: parentId,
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
      const deletion = {
        type: "thread.delete",
        commandId: CommandId.make("delete-parent"),
        threadId: parentId,
      } as const;

      const refused = yield* orchestrator
        .dispatch(deletion)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.threadId, childId);
      assert.isNull((yield* projections.getThreadShell(parentId))?.deletedAt);
      assert.isNull((yield* projections.getThreadShell(childId))?.deletedAt);

      yield* orchestrator.dispatch({
        ...deletion,
        commandId: CommandId.make("delete-parent-user"),
      });
      assert.isNotNull((yield* projections.findThread(childId))?.deletedAt ?? null);
    }),
  );
});
