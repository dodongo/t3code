import type { ScheduledTask } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { ForkHooks } from "../ForkHooks.ts";

export const scheduledWorkspace = ForkHooks.pipe(
  Effect.map((hooks) =>
    Effect.fn("ForkHooks.scheduledWorkspace")(function* (
      task: Pick<ScheduledTask, "createdBy" | "workspaceStrategy">,
      triggeredByMcp: boolean,
    ) {
      return (triggeredByMcp || task.createdBy === "agent") &&
        task.workspaceStrategy.type === "worktree" &&
        (yield* hooks.agentWorkspace({ request: "default" })) === "root"
        ? { type: "root" as const }
        : task.workspaceStrategy;
    }),
  ),
);
