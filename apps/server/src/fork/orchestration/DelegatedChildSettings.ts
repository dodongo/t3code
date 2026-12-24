import type {
  OrchestrationV2AppThread,
  OrchestrationV2Command,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";

export function delegatedChildSettings(
  parent: OrchestrationV2AppThread,
  command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.request" }>,
) {
  const deniedSkills = [
    ...new Set([...(parent.deniedSkills ?? []), ...(command.deniedSkills ?? [])]),
  ].sort();
  const delegationProfile = command.delegationProfile ?? parent.delegationProfile;
  return {
    deniedSkills,
    ...(delegationProfile === undefined ? {} : { delegationProfile }),
    ...(command.workspaceStrategy !== undefined
      ? { branch: null, worktreePath: null, matchProviderSessionCwd: undefined }
      : command.existingWorkspace === undefined
        ? {}
        : {
            ...command.existingWorkspace,
            matchProviderSessionCwd: true as const,
          }),
  };
}

const DELEGATED_RESULT_INLINE_BYTES = 16_000;

export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const label = `${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const handle = task.childThreadId == null ? ` ${taskId}` : "";
        const detail = `Delegated task${handle}${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return `Delegated task ${taskId}${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
}
