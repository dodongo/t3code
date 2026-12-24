import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import { WorkflowAgentError } from "../../workflows/WorkflowAgents.ts";
import { ForkHooks } from "../ForkHooks.ts";

export const workflowWorkspace = ForkHooks.pipe(
  Effect.map((hooks) =>
    Effect.fn("ForkHooks.workflowWorkspace")(function* (
      workspace: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
    ) {
      if (workspace !== undefined && workspace.type !== "root") {
        yield* hooks
          .agentWorkspace({ request: "explicit" })
          .pipe(Effect.mapError(({ message }) => new WorkflowAgentError({ reason: message })));
      }
      return workspace ?? ({ type: "root" } as const);
    }),
  ),
);
