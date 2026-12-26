import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";

export const makeRelaySnooze = Effect.gen(function* () {
  const wakes = yield* FiberMap.make<ThreadId>();
  const hide = Effect.fnUntraced(function* (
    threadId: ThreadId,
    thread: AgentAwarenessThread | null,
    state: RelayAgentActivityState | null,
    childWait: boolean,
    publish: (id: ThreadId) => Effect.Effect<void>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const asleep = thread != null && !childWait && isSnoozed(thread, now);
    const terminal = state?.phase === "completed" || state?.phase === "failed";
    if (asleep && thread.snoozedUntil && state && !terminal) {
      yield* FiberMap.run(
        wakes,
        threadId,
        Effect.sleep(DateTime.toEpochMillis(thread.snoozedUntil) - now).pipe(
          Effect.andThen(() => publish(threadId)),
        ),
      );
    } else {
      yield* FiberMap.remove(wakes, threadId);
    }
    if (asleep || !terminal || !thread?.latestRunCompletedAt) return asleep;
    const completed = DateTime.toEpochMillis(thread.latestRunCompletedAt);
    if (thread.lastSnoozeWakeAt && completed <= DateTime.toEpochMillis(thread.lastSnoozeWakeAt))
      return true;
    return thread.snoozedAt != null && completed <= DateTime.toEpochMillis(thread.snoozedAt);
  });
  return { hide, clear: FiberMap.clear(wakes) };
});
