import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import { ForkHooks } from "../ForkHooks.ts";

export const scheduledWorkspace = ForkHooks.pipe(
  Effect.map((hooks) =>
    Effect.fn("ForkHooks.scheduledWorkspace")(function* (
      task: Pick<ScheduledTask, "workspaceStrategy">,
    ) {
      return task.workspaceStrategy.type !== "root" &&
        (yield* hooks.agentWorkspace({ request: "default" })) === "root"
        ? { type: "root" as const }
        : task.workspaceStrategy;
    }),
  ),
);
