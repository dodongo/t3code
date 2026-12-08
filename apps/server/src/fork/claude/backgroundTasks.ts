import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts";

const CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS: ReadonlyMap<
  string,
  Exclude<OrchestrationV2PendingBackgroundTask["kind"], "subagent">
> = new Map([
  ["local_bash", "command"],
  ["mcp_task", "background_task"],
]);

const CLAUDE_GOAL_DEFERRING_ROSTER_KINDS: ReadonlySet<
  OrchestrationV2PendingBackgroundTask["kind"]
> = new Set(["command", "monitor"]);

export function claudeRosterDefersGoal(
  roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
): boolean {
  return Array.from(roster.values()).some((task) =>
    CLAUDE_GOAL_DEFERRING_ROSTER_KINDS.has(task.kind),
  );
}

export function isClaudeOpaqueBackgroundTaskType(taskType: string | null | undefined): boolean {
  return typeof taskType === "string" && CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.has(taskType);
}

export function claudePendingBackgroundTask(input: {
  readonly taskId: string;
  readonly taskType: string | null;
  readonly startedByMonitor: boolean;
  readonly description: string | undefined;
  readonly parentTaskId: unknown;
  readonly toolUseId: string | undefined;
}): OrchestrationV2PendingBackgroundTask {
  return {
    taskId: input.taskId,
    kind: input.startedByMonitor
      ? "monitor"
      : ((input.taskType === null
          ? undefined
          : CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.get(input.taskType)) ?? "background_task"),
    ...(input.taskType === "mcp_task" ? { detached: true } : {}),
    ...(input.description !== undefined && input.description.trim().length > 0
      ? { description: input.description }
      : {}),
    ...(typeof input.parentTaskId === "string" && input.parentTaskId.trim().length > 0
      ? { parentTaskId: input.parentTaskId }
      : {}),
    ...(input.toolUseId === undefined ? {} : { nativeItemId: input.toolUseId }),
  };
}
