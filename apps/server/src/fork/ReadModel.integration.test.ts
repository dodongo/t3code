import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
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
  "ForkReadModel: returns the thread's newest completed runs in creation order after production pruning",
  () =>
    Effect.gen(function* () {
      const store = yield* ForkReadModel;
      const sql = yield* SqlClient;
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
          Layer.provideMerge(layerMemory),
        ),
      ),
    ),
);
