import type { ScheduledTask } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ForkHooks } from "../ForkHooks.ts";

export const scheduledWorkspace = Effect.serviceOption(ForkHooks).pipe(
  Effect.map((hooks) =>
    Effect.fn("ForkHooks.scheduledWorkspace")(function* (
      task: Pick<ScheduledTask, "createdBy" | "workspaceStrategy">,
    ) {
      return task.createdBy === "agent" &&
        task.workspaceStrategy.type === "worktree" &&
        Option.isSome(hooks) &&
        (yield* hooks.value.agentWorkspace({ request: "default" })) === "root"
        ? { type: "root" as const }
        : task.workspaceStrategy;
    }),
  ),
);
