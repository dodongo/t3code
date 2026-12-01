import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import { expect, it } from "@effect/vitest";
import { layerMemory } from "../persistence/Sqlite.ts";
import { ForkReadModel } from "./ReadModel.ts";

it.effect(
  "ForkReadModel: uses completion and confirmed advisor start sequences on migrated SQLite",
  () =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const sql = yield* SqlClient;
      const time = "2026-01-01T00:00:00.000Z";
      const reviewer = ThreadId.make("reviewer");
      const parent = ThreadId.make("parent");
      yield* sql`INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES ('advisor', 'project', 'Advisor', 'pi', 'full-access', 'default', ${time}, ${time}, '{"delegationProfile":"advisor"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
      VALUES ('task', ${parent}, 'root', 'pi', 'advisor', 'app_owned', 'running', ${time}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
      VALUES ('review-1', ${reviewer}, 1, 'pi', 'completed', ${time}, ${time}, '{}'),
      ('review-2', ${reviewer}, 2, 'pi', 'completed', ${time}, ${time}, '{}')`;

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

      expect(
        (yield* store.completedRuns(reviewer, 1)).map(({ id, sequence }) => [id, sequence]),
      ).toEqual([["review-1", 2]]);
      expect(
        (yield* store.completedRuns(reviewer, 2)).map(({ id, sequence }) => [id, sequence]),
      ).toEqual([
        ["review-1", 2],
        ["review-2", 1],
      ]);
      yield* event(4, "advisor", "run.created", {
        id: "pending",
        status: "queued",
        startedAt: null,
      });
      expect(yield* store.latestChildRunStart(parent, "advisor", 2)).toBe(0);
      yield* event(5, "advisor", "run.updated", {
        id: "failed",
        status: "running",
        startedAt: time,
      });
      yield* event(6, "advisor", "run.updated", {
        id: "failed",
        status: "failed",
        startedAt: time,
      });
      expect(yield* store.latestChildRunStart(parent, "advisor", 2)).toBe(0);
      yield* event(7, "advisor", "provider-turn.updated", {
        id: "turn",
        runAttemptId: "attempt",
        status: "running",
        startedAt: time,
      });
      yield* event(8, "advisor", "provider-turn.updated", {
        id: "turn",
        runAttemptId: "attempt",
        status: "completed",
        startedAt: time,
      });
      expect(yield* store.latestChildRunStart(parent, "advisor", 2)).toBe(7);
      expect(yield* store.latestChildRunStart(parent, "advisor", 7)).toBe(0);
    }).pipe(Effect.provide(ForkReadModel.layer.pipe(Layer.provideMerge(layerMemory)))),
);
