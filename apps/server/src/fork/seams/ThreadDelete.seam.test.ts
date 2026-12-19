import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makeDeletedThreadFiles } from "../threadDeleteCleanup.ts";

const instanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const adapterFor = (id: ProviderInstanceId) =>
  ({
    instanceId: id,
    driver: ProviderDriverKind.make(id),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed for deletes"),
  }) as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-delete-mode-limit" },
    ProviderAdapterRegistry.layerFromAdapters([
      adapterFor(instanceId),
      adapterFor(claudeInstanceId),
    ]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
  ServerSettingsService.layerTest({ threadDeleteFolders: ["~/tmp/{sessionId}"] }),
  NodeServices.layer,
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;
const projectId = ProjectId.make("project:thread-delete-mode-limit");

it.layer(layerTest)("thread delete", (it) => {
  it.effect("finds the deleted thread's session folder in the stored projection", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-delete-seam-" });
      const sessionId = "ba6966d5-754e-4bec-8682-d94f9e870702";
      const folder = path.join(home, "tmp", sessionId);
      yield* fs.makeDirectory(folder, { recursive: true });
      const threadId = ThreadId.make("thread:delete-session-folder");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId,
        title: "Imported Claude session",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-opus" },
        ...supervised,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        importedNativeThread: {
          ref: {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId: sessionId,
            strength: "strong",
          },
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`delete:${threadId}`),
        threadId,
      });

      const removeFolders = yield* makeDeletedThreadFiles;
      yield* removeFolders(threadId, projections).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );

      assert.isFalse(yield* fs.exists(folder));
    }).pipe(Effect.scoped),
  );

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
