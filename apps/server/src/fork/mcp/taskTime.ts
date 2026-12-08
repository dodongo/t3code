import { NodeId, OrchestratorMcpFailure } from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  requireThreadScope,
} from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { addedTimeNotice, steerDelegatedChild } from "../DelegatedTaskTimeLimitReactor.ts";
import { DelegatedTaskTime, readTaskTime } from "../delegatedTaskTime.ts";
import { ForkReadModel } from "../ReadModel.ts";

const orchestrationFailure = ({ message }: { readonly message: string }) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message }));

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const taskTimeErrors = {
  ProjectionStoreSetupError: orchestrationFailure,
  ProjectionStoreApplyEventError: orchestrationFailure,
  ProjectionStoreThreadNotFoundError: orchestrationFailure,
  ProjectionStoreReadError: orchestrationFailure,
  ServerSettingsError: orchestrationFailure,
};

export const toolkit = Toolkit.make(
  Tool.make("t3_task_add_time", {
    description:
      "Add minutes to a running delegated task's time limit, only when it pays off, such as for performance work or a child close to a result. A stopped task continues with `t3_thread_send` under a new limit.",
    parameters: Schema.Struct({
      taskId: NodeId,
      minutes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
    }),
    success: Schema.Struct({
      taskId: NodeId,
      timeLimitMinutes: Schema.Int,
      childNotified: Schema.Boolean.annotate({
        description: "False when the child's turn cannot be steered, so it was not told.",
      }),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext,
      ProjectionStoreV2,
      ServerSettingsService,
      DelegatedTaskTime,
      OrchestratorV2,
      ProviderSessionManagerV2,
      ThreadManagementService,
    ],
  })
    .annotate(Tool.Title, "Add time to a delegated task")
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("t3_task_time", {
    description:
      "Read elapsed time for this task or since the latest human message, and the task limit if set, in seconds.",
    success: Schema.Struct({
      task: Schema.NullOr(
        Schema.Struct({ elapsedSeconds: Schema.Int, limitSeconds: Schema.NullOr(Schema.Int) }),
      ),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext,
      ProjectionStoreV2,
      ServerSettingsService,
      DelegatedTaskTime,
      ForkReadModel,
      ThreadManagementService,
    ],
  })
    .annotate(Tool.Title, "Read delegated task time")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_task_time: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(yield* McpInvocationContext, "t3_task_time");
      return {
        task: yield* readTaskTime(scope.thread.threadId).pipe(
          Effect.catchTags({ SqlError: orchestrationFailure }),
        ),
      };
    }).pipe(Effect.catchTags(taskTimeErrors)),
  ),
  t3_task_add_time: McpToolAccess.actsAsCaller(({ taskId, minutes }) =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(yield* McpInvocationContext, "t3_task_add_time");
      const projections = yield* ProjectionStoreV2;
      const { subagents } = yield* projections.getThreadRecords(
        scope.thread.threadId,
        ["subagents"],
        { subagentIds: [taskId] },
      );
      const task = subagents.find(({ id }) => id === taskId);
      if (task === undefined || task.origin !== "app_owned" || task.childThreadId === null) {
        return yield* invalid(`Task ${taskId} is not a delegated task of this thread.`);
      }
      if (
        task.startedAt === null ||
        (task.status !== "running" && task.status !== "waiting" && task.status !== "pending")
      ) {
        return yield* invalid(
          `Task ${taskId} is ${task.status}. Continue it on its thread with t3_thread_send, which starts a new task with the profile's time limit.`,
        );
      }
      const child = yield* projections.getThread(task.childThreadId);
      const { delegation } = yield* (yield* ServerSettingsService).getSettings;
      const profileLimit =
        child.delegationProfile === undefined
          ? undefined
          : delegation.profiles[child.delegationProfile]?.timeLimitMinutes;
      if (profileLimit === undefined) {
        return yield* invalid(`Task ${taskId} has no time limit.`);
      }
      const added = yield* (yield* DelegatedTaskTime)
        .addMinutes(taskId, minutes, DateTime.toEpochMillis(task.startedAt) + profileLimit * 60_000)
        .pipe(
          Effect.mapError(
            ({ message }) => new OrchestratorMcpFailure({ code: "orchestration_error", message }),
          ),
        );
      if (added === undefined) {
        return yield* invalid(
          `Task ${taskId} already ran out of time. Continue it on its thread with t3_thread_send, which starts a new task with the profile's time limit.`,
        );
      }
      const timeLimitMinutes = profileLimit + added;
      const childNotified = yield* steerDelegatedChild(
        task.childThreadId,
        `${taskId}:added:${added}`,
        addedTimeNotice(timeLimitMinutes, minutes, delegation),
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Delegated task added time was not announced", {
            taskId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      return { taskId, timeLimitMinutes, childNotified };
    }).pipe(Effect.catchTags(taskTimeErrors)),
  ),
});
