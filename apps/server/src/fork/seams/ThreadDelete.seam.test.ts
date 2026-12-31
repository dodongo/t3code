import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { layerNoRepositoryGit } from "../../../testkit/NoRepositoryGit.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { ServerConfig } from "../../config.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";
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
const layerTest = ProviderReplayHarness.layerWithRegistry(
  { name: "thread-delete-mode-limit" },
  ProviderAdapterRegistry.layerFromAdapters([adapterFor(instanceId)]),
  {
    runEffectWorker: false,
    databaseLayer: Sqlite.layerMemory,
    workspace: "/work/app",
    vcsProcessLayer: layerNoRepositoryGit,
  },
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;
const projectId = ProjectId.make("project:thread-delete-mode-limit");

const createParent = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
      title: "Parent",
      modelSelection: { instanceId, model: "gpt-5" },
      ...supervised,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const appendRaisedChild = (
  childId: ThreadId,
  parentId: ThreadId,
  input: {
    readonly sideChat: boolean;
    readonly archived: boolean;
    readonly worktreePath?: string;
  },
) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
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
        title: "Raised child",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath ?? null,
        activeProviderThreadId: null,
        lineage: input.sideChat
          ? {
              parentThreadId: parentId,
              relationshipToParent: "fork",
              rootThreadId: parentId,
              sideChat: true,
            }
          : { parentThreadId: parentId, relationshipToParent: "subagent", rootThreadId: parentId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    if (!input.sideChat) return;
    yield* projections.apply({
      id: EventId.make(`event:${childId}:transfer`),
      type: "context-transfer.created",
      threadId: parentId,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: ContextTransferId.make(`transfer:${childId}`),
        type: "fork",
        sourceThreadId: parentId,
        targetThreadId: childId,
        sourcePoint: { threadId: parentId },
        basePoint: null,
        sourceProviderInstanceId: instanceId,
        targetProviderInstanceId: instanceId,
        targetRunId: null,
        status: "consumed",
        resolution: null,
        createdBy: "user",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      },
    });
  });

const layerDeleteWorker = (home: string, purged: Queue.Queue<ThreadId>) =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-delete-worker" },
    ProviderAdapterRegistry.layerFromAdapters([adapterFor(claudeInstanceId)]),
    {
      databaseLayer: Sqlite.layerMemory,
      workspace: "/work/app",
      vcsProcessLayer: layerNoRepositoryGit,
    },
  ).pipe(
    Layer.provide(
      Layer.effect(
        ForkHooks,
        Effect.gen(function* () {
          const hooks = yield* ForkHooks;
          const removeFolders = yield* makeDeletedThreadFiles;
          return {
            ...hooks,
            deletedThreadFiles: (threadId, store) =>
              removeFolders(threadId, store).pipe(
                Effect.provideService(HostProcess.HomeDirectory, home),
                Effect.ensuring(Queue.offer(purged, threadId)),
              ),
          };
        }),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            ForkHooks.noop,
            ServerSettingsService.layerTest({ threadDeleteFolders: ["~/tmp/{sessionId}"] }),
            Layer.succeed(ServerConfig, { baseDir: home } as ServerConfig["Service"]),
            Layer.succeed(ProjectStoreV2, {
              list: () => Effect.succeed([]),
            } as unknown as ProjectStoreV2["Service"]),
            NodeServices.layer,
          ),
        ),
      ),
    ),
  );

it.live("removes the deleted thread's session folder from the effect worker", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-delete-seam-" });
    const sessionId = "ba6966d5-754e-4bec-8682-d94f9e870702";
    const folder = path.join(home, "tmp", sessionId);
    yield* fs.makeDirectory(folder, { recursive: true });
    const threadId = ThreadId.make("thread:delete-session-folder");
    const purged = yield* Queue.unbounded<ThreadId>();

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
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

      yield* Queue.take(purged);
    }).pipe(Effect.timeout("10 seconds"), Effect.provide(layerDeleteWorker(home, purged)));

    assert.isFalse(yield* fs.exists(folder));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("removes a scratch folder once the last thread working in it is deleted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-delete-scratch-" });
    const folder = path.join(home, "scratch", "2026-12-19-task");
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(path.join(folder, "notes.md"), "notes");
    const parentId = ThreadId.make("thread:delete-scratch-parent");
    const childId = ThreadId.make("thread:delete-scratch-subagent");
    const nestedId = ThreadId.make("thread:delete-scratch-nested");
    const purged = yield* Queue.unbounded<ThreadId>();

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const remove = (threadId: ThreadId) =>
        orchestrator
          .dispatch({
            type: "thread.delete",
            commandId: CommandId.make(`delete:${threadId}`),
            threadId,
          })
          .pipe(Effect.andThen(Queue.take(purged)));
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${parentId}`),
        threadId: parentId,
        projectId,
        title: "Scratch task",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-opus" },
        ...supervised,
        branch: null,
        worktreePath: folder,
        createdBy: "user",
        creationSource: "web",
      });
      yield* appendRaisedChild(childId, parentId, {
        sideChat: false,
        archived: false,
        worktreePath: folder,
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${nestedId}`),
        threadId: nestedId,
        projectId,
        title: "Nested task",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-opus" },
        ...supervised,
        branch: null,
        worktreePath: path.join(folder, "app"),
        createdBy: "user",
        creationSource: "web",
      });

      yield* remove(childId);
      assert.isTrue(yield* fs.exists(path.join(folder, "notes.md")));
      yield* remove(parentId);
      assert.isTrue(yield* fs.exists(path.join(folder, "notes.md")));

      yield* remove(nestedId);
    }).pipe(Effect.timeout("10 seconds"), Effect.provide(layerDeleteWorker(home, purged)));

    assert.isFalse(yield* fs.exists(folder));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.layer(layerTest)("thread delete", (it) => {
  it.effect("refuses to delete a parent whose subagent runs above the limit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentId = ThreadId.make("thread:delete-limit-parent");
      const childId = ThreadId.make("thread:delete-limit-child");
      yield* createParent(parentId);
      yield* appendRaisedChild(childId, parentId, { sideChat: false, archived: false });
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

  it.effect("archives a parent only when the side chats it archives are within the limit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const archive = (threadId: ThreadId) =>
        orchestrator
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`archive:${threadId}`),
            threadId,
          })
          .pipe(Effect.provideService(DispatchModeLimit, supervised));
      const liveParent = ThreadId.make("thread:archive-limit-live-parent");
      const liveSideChat = ThreadId.make("thread:archive-limit-live-side-chat");
      yield* createParent(liveParent);
      yield* appendRaisedChild(liveSideChat, liveParent, { sideChat: true, archived: false });
      const archivedParent = ThreadId.make("thread:archive-limit-archived-parent");
      const archivedSideChat = ThreadId.make("thread:archive-limit-archived-side-chat");
      yield* createParent(archivedParent);
      yield* appendRaisedChild(archivedSideChat, archivedParent, {
        sideChat: true,
        archived: true,
      });
      const archivedAt = (yield* projections.findThread(archivedSideChat))?.archivedAt;
      const busyParent = ThreadId.make("thread:archive-limit-busy-parent");
      const busySideChat = ThreadId.make("thread:archive-limit-busy-side-chat");
      yield* createParent(busyParent);
      yield* appendRaisedChild(busySideChat, busyParent, { sideChat: true, archived: false });
      const now = yield* DateTime.now;
      const taskId = NodeId.make("node:busy-side-chat-task");
      yield* projections.apply({
        id: EventId.make("event:busy-side-chat-task"),
        type: "subagent.updated",
        threadId: busySideChat,
        occurredAt: now,
        nodeId: taskId,
        payload: {
          id: taskId,
          threadId: busySideChat,
          runId: RunId.make("run:busy-side-chat"),
          parentNodeId: NodeId.make("node:busy-side-chat-root"),
          childThreadId: ThreadId.make("thread:busy-side-chat-task"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          providerThreadId: null,
          nativeTaskRef: null,
          prompt: "Work",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });

      const refused = yield* archive(liveParent).pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.threadId, liveSideChat);
      assert.isNull((yield* projections.findThread(liveParent))?.archivedAt);
      assert.isNull((yield* projections.findThread(liveSideChat))?.archivedAt);

      yield* archive(archivedParent);
      assert.isNotNull((yield* projections.findThread(archivedParent))?.archivedAt ?? null);
      assert.deepEqual((yield* projections.findThread(archivedSideChat))?.archivedAt, archivedAt);

      yield* archive(busyParent);
      assert.isNotNull((yield* projections.findThread(busyParent))?.archivedAt ?? null);
      assert.isNull((yield* projections.findThread(busySideChat))?.archivedAt);
    }),
  );
});
