import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  MessageId,
  RunId,
  TurnItemId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Clock from "effect/Clock";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import { HandlersLayer } from "../../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import {
  ProjectionStoreV2,
  layer as projectionLayer,
} from "../../orchestration-v2/ProjectionStore.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { layerFromAdapters } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { layerNoRepositoryGit } from "../../../testkit/NoRepositoryGit.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { pruneClientLabel } from "./protocol.ts";
import { handlers, toolkit } from "./toolkit.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";

const instanceId = ProviderInstanceId.make("codex");
const clientScope: McpInvocationScope = {
  environmentId: EnvironmentId.make("prune"),
  requestNamespace: "prune",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: undefined,
  client: { sessionId: "prune", access: "full-access", label: pruneClientLabel },
};
const layer = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "prune" },
    layerFromAdapters([
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("Prune does not start provider sessions"),
      },
    ]),
    {
      databaseLayer: Sqlite.layerMemory,
      runEffectWorker: false,
      workspace: "/work/app",
      vcsProcessLayer: layerNoRepositoryGit,
    },
  ),
  projectionLayer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(Sqlite.layerMemory)),
  HandlersLayer.layer(handlers),
  Sqlite.layerMemory,
  liveThreadsLayer,
);
const callPrune = (apply: boolean, caller: McpInvocationScope = clientScope, days = 90) =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    return yield* tools
      .handle("t3_thread_prune", { days, apply })
      .pipe(Effect.flatMap(Stream.runCollect));
  }).pipe(Effect.provideService(McpInvocationContext, caller));

it.effect(
  "t3_thread_prune previews and deletes only an idle family through the real orchestrator",
  () => {
    let now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const clock = Clock.Clock.defaultValue();
    const currentTimeMillisUnsafe = () => DateTime.toEpochMillis(now);
    const currentTimeNanosUnsafe = () => BigInt(currentTimeMillisUnsafe()) * 1_000_000n;
    return Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const projection = yield* ProjectionStoreV2;
      const create = (id: string) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: ThreadId.make(id),
          projectId: ProjectId.make("project:prune"),
          title: id,
          modelSelection: { instanceId, model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
      const fork = (source: string, target: string) =>
        orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make(`fork:${target}`),
          sourceThreadId: ThreadId.make(source),
          targetThreadId: ThreadId.make(target),
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        });
      yield* create("idle");
      yield* fork("idle", "idle-child");
      yield* create("protected");
      yield* create("scheduled");
      yield* create("wakes");
      yield* create("running");
      yield* create("queued");
      yield* create("pinned");
      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("pin"),
        threadId: ThreadId.make("pinned"),
      });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-idle"),
        threadId: ThreadId.make("idle"),
      });
      const oldTime = yield* DateTime.now;
      for (const name of ["running", "queued"] as const) {
        const threadId = ThreadId.make(name);
        const runId = RunId.make(`${name}-run`);
        const messageId = MessageId.make(`${name}-message`);
        yield* projection.apply({
          id: EventId.make(`${name}-created`),
          type: "run.created",
          threadId,
          runId,
          occurredAt: oldTime,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: name === "running" ? "running" : "cancelled",
            requestedAt: oldTime,
            startedAt: name === "running" ? oldTime : null,
            completedAt: name === "running" ? null : oldTime,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        if (name === "queued")
          yield* projection.apply({
            id: EventId.make("queued-item-created"),
            type: "turn-item.updated",
            threadId,
            runId,
            occurredAt: oldTime,
            payload: {
              id: TurnItemId.make("queued-item"),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: oldTime,
              completedAt: oldTime,
              updatedAt: oldTime,
              type: "user_message",
              createdBy: "user",
              creationSource: "web",
              inputIntent: "queued_turn",
              messageId,
              text: "Undelivered input",
              attachments: [],
            },
          });
      }

      now = DateTime.add(now, { days: 100 });
      yield* create("recent");
      yield* fork("protected", "recent-child");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode, created_by, creation_source, created_at, updated_at, last_run_status, run_count) VALUES ('test-task', 'Test', '', 0, '{}', 'project:prune', 'scheduled', 'continue', '{}', '{}', 'full-access', 'default', 'user', 'web', '2026-01-01', '2026-01-01', 'never', 0)`;
      const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 90 }));
      const initial = yield* callPrune(false);
      expect(initial[0]?.result).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ threadId: "wakes" })]),
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("wake-thread"),
        threadId: ThreadId.make("wakes"),
        title: "New activity",
      });
      const guarded = yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("prune-wakes"),
        threadId: ThreadId.make("wakes"),
        onlyIfIdleBefore: cutoff,
      });
      expect(guarded).toMatchObject({ storedEvents: [], pruneBlocker: "recent" });
      const preview = yield* callPrune(false);
      expect(preview[0]?.result).toMatchObject({
        entries: [{ threadId: "idle", count: 2, outcome: "candidate" }],
        skipped: {
          recent: 2,
          "descendant-recent": 1,
          "scheduled-task": 1,
          pinned: 1,
          "active-run": 1,
          "queued-input": 1,
        },
      });
      expect((yield* projection.findThread(ThreadId.make("idle")))?.deletedAt).toBeNull();
      const applied = yield* callPrune(true);
      expect(applied[0]?.result).toMatchObject({
        entries: [{ threadId: "idle", count: 2, outcome: "deleted" }],
      });
      for (const id of ["idle", "idle-child"]) {
        expect((yield* projection.findThread(ThreadId.make(id)))?.deletedAt).toBeDefined();
        expect((yield* projection.findThread(ThreadId.make(id)))?.deletedAt).not.toBeNull();
      }
      for (const id of [
        "protected",
        "recent-child",
        "recent",
        "scheduled",
        "wakes",
        "running",
        "queued",
        "pinned",
      ]) {
        expect((yield* projection.findThread(ThreadId.make(id)))?.deletedAt).toBeNull();
      }
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(Clock.Clock, {
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
        currentTimeMillisUnsafe,
        currentTimeMillis: Effect.sync(currentTimeMillisUnsafe),
        currentTimeNanosUnsafe,
        currentTimeNanos: Effect.sync(currentTimeNanosUnsafe),
      }),
    );
  },
);

it.effect("t3_thread_prune refuses an agent thread and a different client label", () =>
  Effect.gen(function* () {
    const tool = toolkit.tools.t3_thread_prune;
    const enabled = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
    for (const caller of [
      {
        ...clientScope,
        client: undefined,
        thread: {
          threadId: ThreadId.make("agent"),
          providerSessionId: "agent",
          providerInstanceId: instanceId,
        },
      },
      {
        ...clientScope,
        client: { sessionId: "other", access: "full-access" as const, label: "other cli" },
      },
    ]) {
      expect(
        yield* Effect.sync(() =>
          enabled?.({ protocolVersion: "2025-06-18", capabilities: {} }),
        ).pipe(Effect.provideService(McpInvocationContext, caller)),
      ).toBe(false);
      const result = yield* callPrune(true, caller);
      expect(result[0]?.result).toMatchObject({ code: "capability_denied" });
    }
  }).pipe(Effect.provide(layer)),
);
