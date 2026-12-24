import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { DeviceClient, ThreadActivity } from "../device/DeviceClient.ts";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";

/**
 * Tells the device server which threads holding a device session may still drive it: a thread
 * with an active run or background work its completion waits on. device_open releases the rest.
 * Any event on a thread that holds a session rereads it, so no event that changes its activity is
 * missed. A thread stops being read once it holds no session.
 */
export const run = Effect.fn("DeviceThreadActivity.run")(function* (
  engine: Pick<OrchestratorV2["Service"], "streamDomainEvents">,
  projections: Pick<ProjectionStoreV2["Service"], "getThreadShell">,
  devices: Pick<DeviceClient["Service"], "stateStream" | "threadActivity">,
) {
  const tracked = new Set<ThreadId>();
  const reported = new Map<ThreadId, string | null>();
  const pending = yield* Queue.unbounded<ThreadId>();
  yield* engine.streamDomainEvents.pipe(
    Stream.runForEach(({ threadId }) =>
      tracked.has(threadId) ? Queue.offer(pending, threadId) : Effect.void,
    ),
    Effect.catchCause((cause) =>
      Effect.logError("Device thread activity event stream failed", { cause }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* devices.stateStream.pipe(
    Stream.runForEach(({ sessions }) => {
      const holding = new Set(sessions.map(({ threadId }) => threadId));
      for (const threadId of tracked) {
        if (holding.has(threadId)) continue;
        tracked.delete(threadId);
        reported.delete(threadId);
      }
      return Queue.offerAll(
        pending,
        [...holding].filter((threadId) => {
          if (tracked.has(threadId)) return false;
          tracked.add(threadId);
          return true;
        }),
      );
    }),
    Effect.catchCause((cause) =>
      Effect.logError("Device thread activity state stream failed", { cause }),
    ),
    Effect.forkScoped({ startImmediately: true }),
  );
  return yield* Effect.forever(
    Effect.gen(function* () {
      const changed: Array<ThreadActivity> = [];
      for (const threadId of new Set(yield* Queue.takeAll(pending))) {
        const thread = yield* Effect.catchCause(projections.getThreadShell(threadId), (cause) =>
          Effect.as(
            Effect.logWarning("Could not read a device holder's thread", { threadId, cause }),
            undefined,
          ),
        );
        if (thread === undefined || !tracked.has(threadId)) continue;
        const holder =
          thread === null ||
          thread.deletedAt !== null ||
          (thread.activeRunId === null &&
            !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []))
            ? null
            : { title: thread.title };
        const title = holder?.title ?? null;
        if (reported.has(threadId) && reported.get(threadId) === title) continue;
        reported.set(threadId, title);
        changed.push({ threadId, holder });
      }
      if (changed.length > 0) yield* devices.threadActivity(changed);
    }),
  );
});
