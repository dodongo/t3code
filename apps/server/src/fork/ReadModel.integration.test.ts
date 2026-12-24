import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect, it } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import * as Maintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { ForkReadModel } from "./ReadModel.ts";
import { freshDatabase } from "../../testkit/FreshDatabase.ts";

it.effect(
  "ForkReadModel: reads a profile's newest runs on one provider instance with each failed run's last provider failure",
  () =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const sql = yield* SqlClient.SqlClient;
      const thread = (id: string, profile: string | null, deletedAt: string | null = null) => sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json)
        VALUES (${id}, 'project', 'title', 'pi', 'full-access', 'default', '2026-01-01', '2026-01-01', ${deletedAt},
          ${JSON.stringify(profile === null ? {} : { delegationProfile: profile })})`;
      yield* thread("neon-a", "reviewer-neon");
      yield* thread("neon-b", "reviewer-neon");
      yield* thread("neon-deleted", "reviewer-neon", "2026-01-02");
      yield* thread("worker", "worker");
      yield* thread("plain", null);
      const run = (
        id: string,
        threadId: string,
        ordinal: number,
        status: string,
        requestedAt: string,
        completedAt: string | null,
        provider = "pi",
        model = "amazon-bedrock/opus",
      ) => sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json, provider_instance_id)
        VALUES (${id}, ${threadId}, ${ordinal}, 'legacy', ${status}, ${requestedAt}, ${completedAt}, ${JSON.stringify({ modelSelection: { instanceId: provider, model } })}, ${provider})`;
      const minute = (value: number) => `2026-01-01T00:${String(value).padStart(2, "0")}:00.000Z`;
      yield* run("a-1", "neon-a", 1, "completed", minute(0), minute(1));
      yield* run("a-2", "neon-a", 2, "failed", minute(2), minute(4));
      yield* run("a-3", "neon-a", 3, "running", minute(8), null);
      yield* run("a-4", "neon-a", 4, "queued", minute(1), null);
      yield* run("a-5", "neon-a", 5, "running", minute(9), null, "claudeAgent");
      for (const index of [6, 7, 8, 9, 10, 11]) {
        yield* run(`a-${index}`, "neon-a", index, "queued", minute(5), null);
      }
      yield* run("b-1", "neon-b", 1, "failed", minute(2), minute(3));
      yield* run("b-2", "neon-b", 2, "cancelled", minute(3), minute(5));
      yield* run("b-3", "neon-b", 3, "completed", minute(6), minute(7), "claudeAgent");
      yield* run("deleted-1", "neon-deleted", 1, "failed", minute(5), minute(6));
      yield* run("worker-1", "worker", 1, "failed", minute(6), minute(7));
      yield* run("b-4", "neon-b", 4, "completed", minute(8), minute(9), "pi", "openai-codex/gpt");
      yield* run("b-5", "neon-b", 5, "running", minute(10), null, "pi", "openai-codex/gpt");
      const item = (
        id: string,
        runId: string,
        ordinal: number,
        type: string,
        payload: object,
      ) => sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${id}, 'neon-a', ${runId}, ${ordinal}, ${type}, 'completed', '2026-01-01', ${JSON.stringify(payload)})`;
      const failure = (message: string) => ({
        failure: { class: "provider_error", message, code: null, retryable: true },
      });
      yield* item("a-2-old", "a-2", 1, "error", failure("Retried error."));
      yield* item("a-2-new", "a-2", 2, "error", failure("Internal error encountered."));
      yield* item("a-2-text", "a-2", 3, "assistant_message", { text: "partial" });
      yield* item("a-1-retried", "a-1", 1, "error", failure("Recovered error."));
      yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES ('broken', 'project', 'title', 'pi', 'full-access', 'default', '2026-01-01', '2026-01-01', 'not json')`;

      const read = (limit: number, model = "amazon-bedrock/opus") =>
        store.recentProfileOutcomes({
          profile: "reviewer-neon",
          providerInstanceId: ProviderInstanceId.make("pi"),
          model,
          limit,
          activeSince: DateTime.makeUnsafe(minute(2)),
        });
      const codex = yield* read(3, "openai-codex/gpt");
      expect(codex.ended.map(({ status }) => status)).toEqual(["completed"]);
      expect(codex.latestActiveAt && DateTime.formatIso(codex.latestActiveAt)).toBe(minute(10));
      const { ended, latestActiveAt } = yield* read(3);
      expect(
        ended.map(({ status, at, failure }) => [status, DateTime.formatIso(at), failure?.message]),
      ).toEqual([
        ["failed", minute(4), "Internal error encountered."],
        ["failed", minute(3), undefined],
        ["completed", minute(1), undefined],
      ]);
      expect(latestActiveAt && DateTime.formatIso(latestActiveAt)).toBe(minute(8));
      expect((yield* read(1)).ended).toHaveLength(1);
      yield* thread("routed", "reviewer-neon");
      yield* run("routed-1", "routed", 1, "running", minute(11), null, "claudeAgent");
      const refused = [
        { selection: { instanceId: "pi", model: "openai-codex/gpt" }, at: minute(12) },
        { selection: { instanceId: "other", model: "amazon-bedrock/opus" }, at: minute(13) },
      ];
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json=json_set(payload_json, '$.profileLaunch.refused', json(${JSON.stringify(refused)}))
        WHERE run_id='routed-1'`;
      const routed = yield* read(1, "openai-codex/gpt");
      expect(routed.ended[0]?.status).toBe("failed");
      expect(routed.ended[0]?.failure?.class).toBe("provider_error");
      expect(DateTime.formatIso(routed.ended[0]!.at)).toBe(minute(12));
      expect((yield* read(3)).ended).toEqual(ended);
    }).pipe(
      Effect.provide(
        ForkReadModel.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(freshDatabase),
        ),
      ),
    ),
);

it.effect(
  "ForkReadModel: returns the thread's newest completed runs in creation order after production pruning",
  () =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const sql = yield* SqlClient.SqlClient;
      const time = "2026-01-01T00:00:00.000Z";
      const reviewer = ThreadId.make("reviewer");
      const parent = ThreadId.make("parent");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('review-1', ${reviewer}, 1, 'pi', 'completed', ${time}, ${time}, '{}'),
      ('review-2', ${reviewer}, 2, 'pi', 'completed', ${time}, ${time}, '{}'),
      ('review-3', ${reviewer}, 3, 'pi', 'failed', ${time}, ${time}, '{}'),
      ('other-review', 'other', 1, 'pi', 'completed', ${time}, ${time}, '{}')`;

      const event = (index: number, thread: string, type: string, payload: object) => sql`
      INSERT INTO orchestration_events
        (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
      VALUES (${index}, ${`event-${index}`}, 'thread', ${thread}, ${index}, ${type}, ${time}, 'system', ${JSON.stringify(payload)}, '{}', 2)`;
      yield* event(1, reviewer, "run.updated", {
        id: "review-2",
        status: "completed",
        startedAt: time,
        completedAt: time,
      });
      yield* event(2, reviewer, "run.updated", {
        id: "review-1",
        status: "completed",
        startedAt: time,
        completedAt: time,
      });
      yield* event(3, reviewer, "run.updated", {
        id: "review-2",
        status: "completed",
        startedAt: time,
        completedAt: time,
      });
      yield* event(4, parent, "run.updated", {});
      yield* sql`UPDATE orchestration_v2_projection_metadata SET last_sequence = 4 WHERE projection_name = 'thread-projections'`;
      const maintenance = yield* Maintenance.ProjectionMaintenanceV2;
      yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("25 hours");
      expect((yield* maintenance.pruneEventStore()).deletedEventCount).toBe(2);

      expect(yield* sql`SELECT sequence FROM orchestration_events WHERE sequence = 2`).toEqual([]);
      expect(yield* store.completedReviewRuns(reviewer, 3)).toEqual(["review-2", "review-1"]);
      expect(yield* store.completedReviewRuns(reviewer, 1)).toEqual(["review-2"]);
    }).pipe(
      Effect.provide(
        Layer.merge(ForkReadModel.layer, Maintenance.layer).pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provideMerge(freshDatabase),
        ),
      ),
    ),
);
