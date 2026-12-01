import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import { expect, it } from "@effect/vitest";
import { TestClock } from "effect/testing";
import * as Maintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import { layerMemory } from "../persistence/Sqlite.ts";
import { ForkReadModel } from "./ReadModel.ts";

it.effect(
  "ForkReadModel: uses durable completion and advisor timestamps after production pruning",
  () =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const sql = yield* SqlClient;
      const time = "2026-01-01T00:00:00.000Z";
      const later = "2026-01-01T00:00:00.001Z";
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

      yield* event(4, parent, "run.updated", {});
      yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at = ${later} WHERE run_id = 'review-1'`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('advisor-run', 'advisor', 1, 'pi', 'queued', ${time}, '{}')`;
      yield* sql`UPDATE orchestration_v2_projection_metadata SET last_sequence = 4 WHERE projection_name = 'thread-projections'`;
      const maintenance = yield* Maintenance.ProjectionMaintenanceV2;
      yield* maintenance.pruneEventStore();
      yield* TestClock.adjust("25 hours");
      expect((yield* maintenance.pruneEventStore()).deletedEventCount).toBe(2);

      expect(yield* sql`SELECT sequence FROM orchestration_events WHERE sequence = 2`).toEqual([]);
      expect((yield* store.completedRuns(reviewer, 1)).map(({ id }) => id)).toEqual(["review-1"]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET completed_at = ${time} WHERE run_id = 'review-1'`;
      expect((yield* store.completedRuns(reviewer, 2)).map(({ id }) => id)).toEqual([
        "review-2",
        "review-1",
      ]);
      expect(yield* store.latestChildRunStart(parent, "advisor", Date.parse(time))).toBe(0);
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET status = 'running', payload_json = json_object('startedAt', ${time}) WHERE run_id = 'advisor-run'`;
      expect(yield* store.latestChildRunStart(parent, "advisor", Date.parse(time))).toBe(0);
      yield* sql`UPDATE orchestration_v2_projection_runs
        SET payload_json = json_object('startedAt', ${later}) WHERE run_id = 'advisor-run'`;
      expect(yield* store.latestChildRunStart(parent, "advisor", Date.parse(time))).toBe(
        Date.parse(later),
      );
    }).pipe(
      Effect.provide(
        Layer.merge(ForkReadModel.layer, Maintenance.layer).pipe(Layer.provideMerge(layerMemory)),
      ),
    ),
);
