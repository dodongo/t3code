import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpTaskCancelInput,
  type OrchestratorMcpTaskCancelResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { CommandId, NodeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { resolveInteractionMode, resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import type { McpThreadInvocationScope } from "../../mcp/McpInvocationContext.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../../orchestration-v2/DispatchModeLimit.ts";
import type { ProjectionRecordField } from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";

type TaskStatus = OrchestratorMcpDelegateTaskResult["status"];

export const cancelLocalTask = Effect.fnUntraced(function* ({
  scope,
  input,
  current,
  childThreadId,
  threadManagement,
  requestKey,
  stableCommandId,
  loadThreadRecords,
  loadTasks,
  threadManagementFailure,
  errorMessage,
  agentStopReason,
  isTerminalTaskStatus,
}: {
  scope: McpThreadInvocationScope;
  input: OrchestratorMcpTaskCancelInput;
  current: OrchestratorMcpDelegateTaskResult;
  childThreadId: ThreadId;
  threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  requestKey: (clientRequestId: string | undefined) => Effect.Effect<string>;
  stableCommandId: (input: {
    scope: McpThreadInvocationScope;
    requestKey: string;
    operation: string;
  }) => CommandId;
  loadThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, K | "thread">, OrchestratorMcpFailure>;
  loadTasks: (
    threadId: ThreadId,
    taskIds: ReadonlyArray<NodeId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Subagent>, OrchestratorMcpFailure>;
  threadManagementFailure: (error: unknown) => OrchestratorMcpFailure;
  errorMessage: (error: unknown) => string;
  agentStopReason: (reason: string | undefined) => string;
  isTerminalTaskStatus: (
    status: TaskStatus,
  ) => status is Extract<TaskStatus, "completed" | "failed" | "cancelled" | "interrupted">;
}): Effect.fn.Return<OrchestratorMcpTaskCancelResult, OrchestratorMcpFailure> {
  const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
    new OrchestratorMcpFailure({ code, message });
  const key = yield* requestKey(input.clientRequestId);
  const parentProjection = yield* loadThreadRecords(scope.thread.threadId, []);
  const assertStoppable = Effect.fn("OrchestratorMcpService.assertStoppable")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<void, OrchestratorMcpFailure> {
    const shell = yield* threadManagement
      .getThreadShell(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    if (shell !== null && shell.deletedAt === null) {
      yield* resolveRuntimeMode(parentProjection.thread.runtimeMode, shell.runtimeMode);
      yield* resolveInteractionMode(parentProjection.thread.interactionMode, shell.interactionMode);
    }
    const childThreadIds = yield* threadManagement
      .listAppOwnedChildThreadIds(threadId)
      .pipe(Effect.mapError(threadManagementFailure));
    for (const childThreadId of childThreadIds) {
      yield* assertStoppable(childThreadId);
    }
  });
  const parentTask = (yield* loadTasks(scope.thread.threadId, [input.taskId])).find(
    (task) => task.id === input.taskId && task.origin === "app_owned",
  );
  const hasDisposedTerminalResult =
    isTerminalTaskStatus(current.status) &&
    parentTask?.completionDelivery?.state === "disposed" &&
    parentTask.result !== null;
  const disposeCompletionDelivery =
    parentTask?.completionDelivery?.state === "disposed"
      ? Effect.void
      : threadManagement
          .dispatch({
            type: "delegated_task.completion-delivery.dispose",
            commandId: stableCommandId({
              scope,
              requestKey: key,
              operation: `cancel-task-completion-delivery:${input.taskId}`,
            }),
            parentThreadId: scope.thread.threadId,
            taskId: input.taskId,
          })
          .pipe(
            Effect.asVoid,
            Effect.mapError((error) =>
              failure(
                "orchestration_error",
                `Unable to dispose delegated task ${input.taskId} completion delivery: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
            ),
          );
  const noInterruptibleRun = failure(
    "task_not_cancellable",
    `Delegated task ${input.taskId} has no interruptible child run.`,
  );
  const hasInterruptibleWork = Effect.fn("OrchestratorMcpService.hasInterruptibleWork")(
    function* () {
      if (current.workState === "waiting_for_children") return true;
      const child = yield* loadThreadRecords(childThreadId, ["runs"]);
      return (
        ThreadManagementService.latestActiveRun(child) !== undefined ||
        child.runs.some(
          (run) =>
            run.status === "queued" &&
            (run.delegatedTaskId === input.taskId || run.id === current.childRunId),
        )
      );
    },
  );
  const stopChild = Effect.gen(function* () {
    const commandId = stableCommandId({
      scope,
      requestKey: key,
      operation: `cancel-task:${input.taskId}`,
    });
    const reason = agentStopReason(input.reason);
    const command = {
      type: "thread.stop" as const,
      commandId,
      threadId: childThreadId,
      stopDelegatedTasks: false,
      reason,
    };
    yield* threadManagement
      .cancelDelegatedTask({
        parentThreadId: scope.thread.threadId,
        taskId: input.taskId,
        command,
        stopDescendants: (remoteDispatch, taskIds) =>
          (current.status === "queued" && taskIds === undefined
            ? hasInterruptibleWork()
            : Effect.succeed(true)
          ).pipe(
            Effect.flatMap((eligible) =>
              !eligible
                ? Effect.fail(noInterruptibleRun)
                : taskIds === undefined
                  ? assertStoppable(childThreadId)
                  : loadThreadRecords(childThreadId, ["subagents"]).pipe(
                      Effect.flatMap(({ subagents }) =>
                        Effect.forEach(
                          subagents.filter(
                            (task) => taskIds.includes(task.id) && task.childThreadId !== null,
                          ),
                          (task) => assertStoppable(task.childThreadId!),
                          { discard: true },
                        ),
                      ),
                    ),
            ),
            Effect.andThen(
              threadManagement.stopDelegatedTasks({
                threadId: childThreadId,
                commandId,
                reason,
                remoteDispatch,
                ...(taskIds === undefined ? {} : { taskIds }),
              }),
            ),
          ),
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "OrchestratorMcpFailure"
            ? error
            : failure(
                "task_not_cancellable",
                `Unable to stop delegated task ${input.taskId}: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
              ),
        ),
      );
    if (hasDisposedTerminalResult) return;
    const stopped = yield* threadManagement
      .getThreadRecords(childThreadId, ["runs", "messages"], { messageRoles: ["user"] })
      .pipe(Effect.mapError(threadManagementFailure));
    const parentMessageIds = new Set(
      stopped.messages
        .filter((message) => message.senderThreadId === scope.thread.threadId)
        .map((message) => message.id),
    );
    for (const run of stopped.runs) {
      if (
        run.status !== "queued" ||
        (run.delegatedTaskId === undefined
          ? run.id !== current.childRunId && !parentMessageIds.has(run.userMessageId)
          : run.delegatedTaskId !== input.taskId)
      )
        continue;
      yield* threadManagement
        .dispatch({
          type: "queued-run.cancel",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: `cancel-task-queued-run:${run.id}`,
          }),
          threadId: childThreadId,
          runId: run.id,
        })
        .pipe(Effect.mapError(threadManagementFailure));
    }
  });
  const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
  const stopWithinLimit = stopChild.pipe(
    Effect.provideService(DispatchModeLimit, {
      runtimeMode: parentProjection.thread.runtimeMode,
      interactionMode: parentProjection.thread.interactionMode,
      refused,
    }),
    Effect.catch((error) =>
      Effect.flatMap(Ref.get(refused), (refusal) =>
        Effect.fail(
          refusal === undefined
            ? error
            : failure(
                refusal.mode === "runtime"
                  ? "runtime_mode_escalation_denied"
                  : "interaction_mode_escalation_denied",
                `Thread ${refusal.threadId} now runs in ${refusal.runtimeMode}/${refusal.interactionMode} mode, above this thread's; its user changed it while the task was being cancelled.`,
              ),
        ),
      ),
    ),
  );
  const cancelOrphan = Effect.gen(function* () {
    if (parentTask?.runId == null || !isOrchestrationV2WorkActive(parentTask.status)) return false;
    yield* threadManagement.dispatch({
      type: "subagent.stop",
      commandId: stableCommandId({
        scope,
        requestKey: key,
        operation: `cancel-task-orphan:${input.taskId}`,
      }),
      threadId: scope.thread.threadId,
      runId: parentTask.runId,
      subagentId: parentTask.id,
    });
    const { subagents } = yield* threadManagement.getThreadRecords(
      scope.thread.threadId,
      ["subagents"],
      { subagentIds: [input.taskId] },
    );
    return subagents.some((task) => task.id === input.taskId && task.status === "cancelled");
  }).pipe(Effect.mapError(threadManagementFailure));
  if (hasDisposedTerminalResult) {
    if (current.status === "failed") yield* stopWithinLimit;
    return {
      taskId: input.taskId,
      status: current.status,
    } satisfies OrchestratorMcpTaskCancelResult;
  }
  if (isTerminalTaskStatus(current.status)) {
    yield* stopWithinLimit;
    const cancelled = yield* cancelOrphan;
    yield* disposeCompletionDelivery;
    return {
      taskId: input.taskId,
      status: cancelled ? "cancelled" : current.status,
    } satisfies OrchestratorMcpTaskCancelResult;
  }
  if (current.status !== "queued" && !(yield* hasInterruptibleWork())) {
    if (yield* cancelOrphan) return { taskId: input.taskId, status: "cancelled" };
    return yield* noInterruptibleRun;
  }
  const stopResult = yield* Effect.result(stopWithinLimit);
  if (stopResult._tag === "Failure") {
    if (stopResult.failure === noInterruptibleRun && (yield* cancelOrphan)) {
      return { taskId: input.taskId, status: "cancelled" };
    }
    return yield* stopResult.failure;
  }
  yield* disposeCompletionDelivery.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("orchestrator-mcp.cancel-task.delivery-dispose-failed", {
        taskId: input.taskId,
        cause,
      }),
    ),
  );
  return {
    taskId: input.taskId,
    status: "cancel_requested",
  };
});
