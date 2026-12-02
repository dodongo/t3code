import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { WorkflowAgentError } from "../../workflows/WorkflowAgents.ts";
import { checkAgentWorkspace } from "./check.ts";

export const workflowWorkspace = Effect.fn("ForkHooks.workflowWorkspace")(function* (
  workspace: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
) {
  if (workspace?.type === "worktree") {
    yield* checkAgentWorkspace({ request: "explicit" }).pipe(
      Effect.mapError(({ message }) => new WorkflowAgentError({ reason: message })),
    );
  }
  return workspace ?? ({ type: "root" } as const);
});
