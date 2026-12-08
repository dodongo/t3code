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
import { steerDelegatedChild } from "../DelegatedTaskTimeLimitReactor.ts";
import { DelegatedTaskTime } from "../delegatedTaskTime.ts";

const orchestrationFailure = ({ message }: { readonly message: string }) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message }));

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const toolkit = Toolkit.make(
  Tool.make("t3_task_add_time", {
    description:
      "Add minutes to the time limit of one of your running delegated tasks. Add time only when it pays for itself, such as for performance work that saves more time later, or for a child close to a result as its time runs out. A task that already stopped continues on its thread with `t3_thread_send`, which starts a new task with the profile's time limit.",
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
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_task_add_time: McpToolAccess.actsAsCaller(({ taskId, minutes }) =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(yield* McpInvocationContext, "t3_task_add_time");
      const projections = yield* ProjectionStoreV2;
      const { subagents } = yield* projections.getThreadRecords(scope.thread.threadId, [
        "subagents",
      ]);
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
        `You have ${minutes} more minutes for this task: ${timeLimitMinutes} minutes in total.`,
      ).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Delegated task added time was not announced", {
            taskId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      return { taskId, timeLimitMinutes, childNotified };
    }).pipe(
      Effect.catchTags({
        ProjectionStoreSetupError: orchestrationFailure,
        ProjectionStoreApplyEventError: orchestrationFailure,
        ProjectionStoreThreadNotFoundError: orchestrationFailure,
        ProjectionStoreReadError: orchestrationFailure,
        ServerSettingsError: orchestrationFailure,
      }),
    ),
  ),
});
