import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProjectionStoreV2Shape } from "../../orchestration-v2/ProjectionStore.ts";
import { liveRunStatuses, pruneBlocker } from "./eligibility.ts";

export const readPruneBlocker = Effect.fn("threadPrune.readBlocker")(function* (
  store: ProjectionStoreV2Shape,
  threadId: ThreadId,
  cutoff: number,
) {
  const thread = yield* store.findThread(threadId);
  if (thread === null || thread.deletedAt !== null) return pruneBlocker(null, cutoff);
  const updatedAt = DateTime.toEpochMillis(thread.updatedAt);
  const pinned = thread.pinnedAt != null;
  const preliminary = pruneBlocker(
    {
      updatedAt,
      pinned,
      runStatuses: [],
      queuedInput: false,
      pendingBackground: false,
      pendingRequest: false,
      scheduled: false,
    },
    cutoff,
  );
  if (preliminary !== null) return preliminary;
  const { runs, runtimeRequests } = yield* store.getThreadRecords(
    threadId,
    ["runs", "runtimeRequests"],
    { runStatuses: liveRunStatuses(), runtimeRequestStatuses: ["pending"] },
  );
  const shell = yield* store.getThreadShell(threadId);
  if (shell === null) return pruneBlocker(null, cutoff);
  const bindings = yield* store.getPruneBindings(threadId);
  return pruneBlocker(
    {
      updatedAt,
      pinned,
      runStatuses: runs.map((run) => run.status),
      ...bindings,
      pendingBackground: (shell.pendingBackgroundTasks?.length ?? 0) > 0,
      pendingRequest: shell.pendingRuntimeRequest !== null || runtimeRequests.length > 0,
    },
    cutoff,
  );
});
