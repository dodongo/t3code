import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { SqlClient } from "effect/sql/SqlClient";
import { HandlersLayer } from "../../mcp/McpToolAccess.ts";
import { layerMemory } from "../../persistence/Sqlite.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { handlers, layerReadModel, toolkit } from "./approvals.ts";

const profile = { model: "openai:replay", checkout: "shared", deniedSkills: [] } as const;
const reviewLoop = { maxRounds: 3, maxLowScores: 2, lowScore: 3 };
const layer = Layer.mergeAll(
  HandlersLayer.layer(handlers),
  layerReadModel,
  ServerSettingsService.layerTest({
    delegation: {
      profiles: {
        worker: profile,
        reviewer: { ...profile, reviewLoop },
        "reviewer-neon": { ...profile, reviewLoop },
      },
    },
  }),
).pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provideMerge(layerMemory));

it.effect(
  "t3_review_approvals: returns approvals from the newest 50 completed runs of every review loop profile without delivering a child result",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const tools = yield* toolkit;
      const time = "2026-01-01T00:00:00.000Z";
      const newest = "a".repeat(40);
      const oldest = "b".repeat(40);
      const rejected = "c".repeat(40);
      const neon = "e".repeat(40);
      const neonLow = "1".repeat(40);
      const approve = (head: string, score = 4) =>
        `VERDICT: APPROVE\nSCORE: ${score}/5\nHEAD: ${head}`;
      const modelSelection = { instanceId: "pi", model: "replay" };
      for (const [id, delegationProfile, origin] of [
        ["main", undefined, undefined],
        ["fork", undefined, undefined],
        ["reviewer", "reviewer", "app_owned"],
        ["neon", "reviewer-neon", "app_owned"],
        ["worker", "worker", "app_owned"],
        ["native", "reviewer", "provider_native"],
        ["second", "reviewer", "app_owned"],
      ] as const) {
        const payload = {
          id,
          delegationProfile,
          modelSelection,
          projectId: "project",
          title: id,
          providerInstanceId: "pi",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          forkedFrom: null,
          createdBy: "system",
          creationSource: "server",
          archivedAt: null,
          deletedAt: null,
          createdAt: time,
          updatedAt: time,
          lineage: {
            parentThreadId: id === "main" ? null : "main",
            relationshipToParent: id === "main" ? null : id === "fork" ? "fork" : "subagent",
            rootThreadId: "main",
          },
        };
        yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${id}, 'project', ${id}, 'pi', 'full-access', 'default', ${time}, ${time}, ${JSON.stringify(payload)})`;
        if (origin) {
          yield* sql`INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, completion_delivery_state, payload_json)
          VALUES (${`task-${id}`}, 'main', 'root', 'pi', ${id}, ${origin}, 'completed', ${time}, 'pending', '{}')`;
        }
      }
      for (const [index, { text, status = "completed", threadId = "reviewer" }] of [
        { text: approve("d".repeat(40)) },
        ...Array.from({ length: 38 }, () => ({ text: "No approval" })),
        { text: approve(oldest) },
        { text: "VERDICT: APPROVE\nSCORE: 4/5" },
        { text: `VERDICT: APPROVE\nSCORE: 9/10\nHEAD: ${rejected}` },
        { text: approve(rejected, 4.5) },
        { text: approve(rejected, 6) },
        { text: approve("f".repeat(39)) },
        { text: approve("g".repeat(40)) },
        { text: approve("f".repeat(41)) },
        { text: approve(rejected, 3) },
        { text: approve(rejected).replace("VERDICT: ", "VERDICT:  ") },
        { text: `${approve(rejected)} ` },
        { text: approve(rejected).replace("APPROVE", "CHANGES") },
        { text: `Quoted reply:\n${approve(rejected)}` },
        { text: approve(rejected), status: "failed" },
        { text: approve(rejected), status: "interrupted" },
        { text: approve(rejected), threadId: "worker" },
        { text: approve(rejected), threadId: "native" },
        { text: `Ruling:\n${approve(rejected)}`, threadId: "neon" },
        { text: approve(neonLow, 3), threadId: "neon" },
        { text: approve(neon, 5), threadId: "neon" },
        { text: ` \n${approve(newest)}\n\nReviewed.`, threadId: "second" },
      ].entries()) {
        const id = `run-${index}`;
        const ordinal = index + 1;
        const messageId = `message-${index}`;
        const run = {
          id,
          threadId,
          ordinal,
          providerInstanceId: "pi",
          modelSelection,
          providerThreadId: null,
          userMessageId: `user-${index}`,
          rootNodeId: null,
          activeAttemptId: null,
          status,
          requestedAt: time,
          startedAt: time,
          completedAt: time,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES (${id}, ${threadId}, ${ordinal}, 'pi', ${status}, ${time}, ${time}, ${JSON.stringify(run)})`;
        const message = {
          id: messageId,
          threadId,
          runId: id,
          nodeId: null,
          role: "assistant",
          text,
          streaming: false,
          attachments: [],
          createdAt: time,
          updatedAt: time,
          createdBy: "agent",
          creationSource: "server",
        };
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
        VALUES (${messageId}, ${threadId}, ${id}, 'assistant', 0, ${time}, ${time}, ${JSON.stringify(message)})`;
      }
      const call = (threadId: string) =>
        tools.handle("t3_review_approvals", { threadId }).pipe(Effect.flatMap(Stream.runCollect));
      const delivery = sql`SELECT subagent_id, completion_delivery_state, payload_json FROM orchestration_v2_projection_subagents ORDER BY subagent_id`;
      const before = yield* delivery;
      expect(yield* call("main")).toMatchObject([
        { result: { isChild: false, approvedHeads: [newest, neon, oldest] } },
      ]);
      expect(yield* call("fork")).toMatchObject([
        { result: { isChild: false, approvedHeads: [] } },
      ]);
      expect(yield* call("reviewer")).toMatchObject([
        { result: { isChild: true, approvedHeads: [] } },
      ]);
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      yield* settings.updateSettings({
        delegation: {
          ...delegation,
          profiles: {
            ...delegation.profiles,
            reviewer: { ...profile, reviewLoop: { ...reviewLoop, approveScore: 5 } },
            "reviewer-neon": { ...profile, reviewLoop: { ...reviewLoop, approveScore: 3 } },
          },
        },
      });
      expect(yield* call("main")).toMatchObject([
        { result: { isChild: false, approvedHeads: [neon, neonLow] } },
      ]);
      expect(yield* delivery).toEqual(before);
      expect(yield* call("missing")).toMatchObject([{ isFailure: true }]);
    }).pipe(Effect.provide(layer)),
);
