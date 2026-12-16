import type { DelegationSettings, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { ForkReadModel } from "./ReadModel.ts";

export function taskTimeLimitSeconds(
  profile: DelegationSettings["profiles"][string] | undefined,
  model: string,
) {
  const byModel = profile?.timeLimitMinutesByModel;
  const minutes =
    byModel && Object.hasOwn(byModel, model) ? byModel[model] : profile?.timeLimitMinutes;
  return minutes === undefined ? undefined : minutes * 60;
}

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

  const assignment = yield* (yield* ForkReadModel).latestParentAssignment(
    threadId,
    parentThreadId,
    task.startedAt,
  );
  let limitSeconds = assignment?.limitSeconds;
  if (limitSeconds == null && child.delegationProfile !== undefined) {
    const { delegation } = yield* (yield* ServerSettingsService).getSettings;
    limitSeconds = taskTimeLimitSeconds(
      delegation.profiles[child.delegationProfile],
      child.modelSelection.model,
    );
  }
  return {
    child,
    task,
    startedAt: assignment?.startedAt ?? DateTime.toEpochMillis(task.startedAt),
    limitSeconds: limitSeconds ?? null,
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
