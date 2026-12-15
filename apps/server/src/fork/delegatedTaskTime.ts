import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ForkReadModel } from "./ReadModel.ts";
export const getActiveTaskTime = Effect.fn("DelegatedTaskTime.getActiveTaskTime")(function* (
  threadId: ThreadId,
) {
  const projections = yield* ProjectionStoreV2;
  const child = yield* projections.getThread(threadId);
  const { parentThreadId } = child.lineage;
  if (parentThreadId === null || child.archivedAt !== null || child.deletedAt !== null) return null;

  const { subagents } = yield* projections.getThreadRecords(parentThreadId, ["subagents"], {
    subagentChildThreadIds: [threadId],
  });
  const task = subagents.find(
    (task) =>
      task.childThreadId === threadId &&
      task.origin === "app_owned" &&
      task.startedAt !== null &&
      (task.status === "running" || task.status === "waiting" || task.status === "pending"),
  );
  if (task?.startedAt == null) return null;

  const { delegation } = yield* (yield* ServerSettingsService).getSettings;
  const profile = child.delegationProfile;
  const profileLimit =
    profile === undefined ? undefined : delegation.profiles[profile]?.timeLimitMinutes;
  const sentAt = yield* (yield* ForkReadModel).latestParentThreadSendAt(
    threadId,
    parentThreadId,
    task.startedAt,
  );
  return {
    child,
    task,
    startedAt: sentAt ?? DateTime.toEpochMillis(task.startedAt),
    limitSeconds: profileLimit === undefined ? null : profileLimit * 60,
  };
});

export const readTaskTime = Effect.fn("DelegatedTaskTime.readTaskTime")(function* (
  threadId: ThreadId,
) {
  const timing = yield* getActiveTaskTime(threadId);
  const startedAt =
    timing?.startedAt ?? (yield* (yield* ForkReadModel).latestHumanMessageAt(threadId));
  if (startedAt === null) return null;
  const now = yield* Clock.currentTimeMillis;
  return {
    elapsedSeconds: Math.floor((now - startedAt) / 1_000),
    limitSeconds: timing?.limitSeconds ?? null,
  };
});
