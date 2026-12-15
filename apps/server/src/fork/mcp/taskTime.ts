import { NodeId, OrchestratorMcpFailure } from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { assertSameLink } from "../../mcp/linkOrigin.ts";
import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  requireThreadScope,
} from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { assertTargetWithinLimits } from "../../mcp/threadAccess.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { DelegatedTaskDeadlines } from "../DelegatedTaskDeadlines.ts";
import { getActiveTask, readTaskTime } from "../delegatedTaskTime.ts";
import { ForkReadModel } from "../ReadModel.ts";

const orchestrationFailure = ({ message }: { readonly message: string }) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message }));

const taskProjectionErrors = {
  ProjectionStoreSetupError: orchestrationFailure,
  ProjectionStoreApplyEventError: orchestrationFailure,
  ProjectionStoreThreadNotFoundError: orchestrationFailure,
  ProjectionStoreReadError: orchestrationFailure,
  SqlError: orchestrationFailure,
};

const taskNotFound = (taskId: NodeId) =>
  new OrchestratorMcpFailure({
    code: "task_not_found",
    message: `No active local profiled task ${taskId} belongs to this thread.`,
  });

export const toolkit = Toolkit.make(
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
      ForkReadModel,
      ThreadManagementService,
      DelegatedTaskDeadlines,
    ],
  })
    .annotate(Tool.Title, "Read delegated task time")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("task_set_deadline", {
    description:
      "Set seconds remaining for an active local profiled task you delegated. Shorten or extend based on when you need its result. Follow-ups keep this deadline. The delegate sees it in its task clock. This won't resume a waiting task or undo an interruption.",
    parameters: Schema.Struct({
      taskId: NodeId,
      remainingSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86_400 })),
    }),
    success: Schema.Struct({ taskId: NodeId, deadlineAt: Schema.String }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext,
      ProjectionStoreV2,
      ThreadManagementService,
      DelegatedTaskDeadlines,
    ],
  })
    .annotate(Tool.Title, "Set delegated task deadline")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_task_time: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(yield* McpInvocationContext, "t3_task_time");
      return {
        task: yield* readTaskTime(scope.thread.threadId),
      };
    }).pipe(
      Effect.catchTags({ ...taskProjectionErrors, ServerSettingsError: orchestrationFailure }),
    ),
  ),
  task_set_deadline: McpToolAccess.actsAsCaller(({ taskId, remainingSeconds }, caller) =>
    Effect.gen(function* () {
      const scope = yield* requireThreadScope(caller.scope, "task_set_deadline");
      if (!scope.capabilities.has("orchestration")) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This credential cannot control threads.",
        });
      }
      const parentId = scope.thread.threadId;
      const projections = yield* ProjectionStoreV2;
      const { subagents } = yield* projections.getThreadRecords(parentId, ["subagents"], {
        subagentIds: [taskId],
      });
      const childId = subagents.find(
        (task) => task.id === taskId && task.threadId === parentId && task.origin === "app_owned",
      )?.childThreadId;
      if (childId == null) return yield* taskNotFound(taskId);
      const deadlines = yield* DelegatedTaskDeadlines;
      return yield* deadlines.withLock(
        childId,
        Effect.gen(function* () {
          const active = yield* getActiveTask(childId);
          if (
            active === null ||
            active.task.id !== taskId ||
            active.child.lineage.parentThreadId !== parentId ||
            active.child.delegationProfile === undefined
          ) {
            return yield* taskNotFound(taskId);
          }
          yield* assertTargetWithinLimits(caller.limits, active.child, scope.client);
          yield* assertSameLink(caller, active.child);
          const deadline = (yield* Clock.currentTimeMillis) + remainingSeconds * 1_000;
          yield* deadlines.set(taskId, childId, deadline);
          return { taskId, deadlineAt: DateTime.formatIso(DateTime.makeUnsafe(deadline)) };
        }),
      );
    }).pipe(Effect.catchTags(taskProjectionErrors)),
  ),
});
