import {
  type CommandId,
  isOrchestrationV2WorkActive,
  OrchestrationV2StopBackgroundTaskError,
  type OrchestrationV2StopBackgroundTaskInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import type { makeCodemodeTasks } from "../mcp/codemodeTasks.ts";

export const makeStopBackgroundTask = (tasks: Effect.Success<typeof makeCodemodeTasks>) =>
  Effect.fn("Fork.stopBackgroundTask")(function* (
    input: OrchestrationV2StopBackgroundTaskInput,
    threads: Pick<
      ThreadManagementServiceShape,
      "getThreadRecords" | "cancelDelegatedTask" | "dispatch"
    >,
    commandId: Effect.Effect<CommandId>,
  ): Effect.fn.Return<void, OrchestrationV2StopBackgroundTaskError> {
    if (input.kind === "background_task") {
      const result = yield* tasks.stopTask(input);
      if (result !== "stopped")
        return yield* new OrchestrationV2StopBackgroundTaskError({ reason: result });
      return;
    }
    const failed = () => new OrchestrationV2StopBackgroundTaskError({ reason: "stop_failed" });
    const { threadId, runId, taskId } = input;
    const { thread, subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"], { subagentIds: [taskId] })
      .pipe(Effect.mapError(failed));
    const agent = subagents.find((row) => row.id === taskId && row.runId === runId);
    if (
      !agent ||
      agent.result !== null ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      !(
        isOrchestrationV2WorkActive(agent.status) ||
        (agent.origin === "app_owned" && agent.status === "idle")
      )
    ) {
      return yield* new OrchestrationV2StopBackgroundTaskError({ reason: "not_running" });
    }
    if (agent.workflow !== undefined) {
      return yield* new OrchestrationV2StopBackgroundTaskError({ reason: "unsupported" });
    }
    if (
      agent.origin === "app_owned" &&
      agent.childThreadId !== null &&
      agent.remoteChild === undefined
    ) {
      return yield* threads
        .cancelDelegatedTask({
          parentThreadId: threadId,
          expectedParentRunId: runId,
          taskId,
          command: {
            type: "thread.stop",
            threadId: agent.childThreadId,
            commandId: yield* commandId,
            stopDelegatedTasks: false,
          },
        })
        .pipe(Effect.mapError(failed));
    }
    if (
      agent.origin !== "provider_native" ||
      agent.driver !== "claudeAgent" ||
      agent.nativeTaskRef?.strength !== "strong" ||
      agent.nativeTaskRef.nativeId === null
    ) {
      return yield* new OrchestrationV2StopBackgroundTaskError({ reason: "unsupported" });
    }
    yield* threads
      .dispatch({
        type: "subagent.stop",
        threadId,
        runId,
        subagentId: taskId,
        commandId: yield* commandId,
      })
      .pipe(Effect.mapError(failed));
  });
