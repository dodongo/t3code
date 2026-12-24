import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  requireThreadScope,
} from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { readTaskTime } from "../delegatedTaskTime.ts";
import { ForkReadModel } from "../ReadModel.ts";

const orchestrationFailure = ({ message }: { readonly message: string }) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "orchestration_error", message }));

const taskTimeErrors = {
  ProjectionStoreSetupError: orchestrationFailure,
  ProjectionStoreApplyEventError: orchestrationFailure,
  ProjectionStoreThreadNotFoundError: orchestrationFailure,
  ProjectionStoreReadError: orchestrationFailure,
  ServerSettingsError: orchestrationFailure,
};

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
});
