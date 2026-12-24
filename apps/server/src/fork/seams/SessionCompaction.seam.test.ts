import { expect, it } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  makeThread,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../../testkit/PersistenceLayers.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { normalizeSystemNotice } from "../compactCommand.ts";

const report =
  "session-compact: kept ~14.5k tok tail (mid-turn cut, oversized tail), summarized 3511.";
const reports = [
  report,
  "session-compact: kept ~900 tok tail (mid-turn cut, no user anchor), summarized 3.",
  "session-compact: kept 2/9 turns, ~4.0k tok (summarized 23, smart-keep).",
  "session-compact: kept 0/69 turns, ~10.1k tok (summarized 3640).",
];

const live = Layer.effect(
  ForkHooks,
  Effect.map(ForkHooks, (hooks) => ({ ...hooks, normalizeSystemNotice })),
).pipe(Layer.provide(ForkHooks.noop));

it.effect.each(["live", "noop"] as const)(
  "preserves compaction reports and real alerts with %s hooks",
  (mode) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:compaction"), now);
      const notices = [
        ...reports.map((message) => ({ fields: { message }, informational: true })),
        ...[
          { message: report, level: "info" as const },
          { message: report, level: "warning" as const },
          { message: report, level: "error" as const },
          { message: report, status: "failed" as const },
          { message: report, mcpSignIn: { server: "example" } },
          { message: `${report}\nCould not restore context` },
          { message: "session-compact: kept no messages due to an error" },
          { message: "session-compact: automatic compaction failed: timeout" },
        ].map((fields) => ({ fields, informational: false })),
      ].map(({ fields, informational }, index) => ({
        informational,
        item: {
          id: TurnItemId.make(`notice:${index}`),
          type: "system_notice" as const,
          threadId: thread.id,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: index + 1,
          status: "completed" as const,
          title: "preCompact hook (sessionFlags)",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          ...fields,
        },
      }));
      const sink = yield* EventSinkV2;
      const projections = yield* ProjectionStoreV2;
      const stored = yield* sink.write({
        events: [
          threadCreatedEvent("created", thread),
          ...notices.map(({ item }) => turnItemUpdatedEvent(`event:${item.id}`, item)),
        ],
      });
      const expected = notices.map(({ item, informational }) =>
        mode === "live" && informational ? { ...item, level: "info" } : item,
      );
      expect(stored.slice(1).map(({ event }) => event.payload)).toEqual(expected);
      const projection = yield* projections.getThreadProjection(thread.id);
      expect(projection.turnItems).toEqual(expected);
    }).pipe(
      Effect.provide(
        makePersistenceLayers().layerAll.pipe(
          Layer.provide(mode === "live" ? live : ForkHooks.noop),
        ),
      ),
    ),
);
