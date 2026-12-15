import type { ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { DelegatedTaskDeadlines } from "./DelegatedTaskDeadlines.ts";
import { ForkReadModel } from "./ReadModel.ts";

export const getActiveTask = Effect.fn("DelegatedTaskTime.getActiveTask")(function* (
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
  return { child, task, startedAt: task.startedAt };
});

export const getActiveTaskTime = Effect.fn("DelegatedTaskTime.getActiveTaskTime")(function* (
  threadId: ThreadId,
) {
  const active = yield* getActiveTask(threadId);
  if (active === null) return null;
  const { child, task, startedAt } = active;
  const taskStart = DateTime.toEpochMillis(startedAt);
  const override = yield* (yield* DelegatedTaskDeadlines).get(task.id);
  if (override !== null) return { child, task, startedAt: taskStart, deadline: override };

  const { delegation } = yield* (yield* ServerSettingsService).getSettings;
  const profile = child.delegationProfile;
  const profileLimit =
    profile === undefined ? undefined : delegation.profiles[profile]?.timeLimitMinutes;
  const sentAt = yield* (yield* ForkReadModel).latestParentThreadSendAt(
    threadId,
    task.threadId,
    startedAt,
  );
  const clockStart = sentAt ?? taskStart;
  return {
    child,
    task,
    startedAt: clockStart,
    deadline: profileLimit === undefined ? null : clockStart + profileLimit * 60_000,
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
    limitSeconds:
      timing?.deadline == null ? null : Math.ceil((timing.deadline - startedAt) / 1_000),
  };
});
