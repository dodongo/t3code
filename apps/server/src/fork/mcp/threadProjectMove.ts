import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { hiddenFromOutsideClients, McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { readCaller, unavailable } from "../../mcp/threadAccess.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import {
  ThreadWorkspaceService,
  threadWorkspaceMoveRefusal,
} from "../../project/ThreadWorkspaceService.ts";

export const toolkit = Toolkit.make(
  Tool.make("t3_move_threads_to_project", {
    description:
      "Move threads to a project on this machine. Omit threadIds for this thread. Moving multiple threads preserves their organization and is not atomic. Source files stay where they are; the next run uses the project root. Moving stops any work still running in the thread. An active caller queues its own move for after the turn. Verify queued moves after the turn ends.",
    parameters: Schema.Struct({
      projectId: ProjectId,
      threadIds: Schema.optional(Schema.NonEmptyArray(ThreadId).check(Schema.isMaxLength(50))),
    }),
    success: Schema.Struct({
      results: Schema.Array(
        Schema.Union([
          Schema.Struct({ threadId: ThreadId, status: Schema.Literals(["moved", "queued"]) }),
          Schema.Struct({
            threadId: ThreadId,
            status: Schema.Literal("failed"),
            message: Schema.String,
          }),
        ]),
      ),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [
      McpInvocationContext,
      ThreadWorkspaceService,
      ThreadManagementService,
      ProjectService,
      ManagedProjectFolders,
      FileSystem.FileSystem,
    ],
  })
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
);

export const handlers = McpToolAccess.toLayer(
  toolkit,
  Effect.gen(function* () {
    const pending = yield* FiberMap.make<ThreadId, void>();
    return {
      t3_move_threads_to_project: McpToolAccess.writesThreads(
        (input) => input.threadIds ?? [],
        (input) =>
          Effect.gen(function* () {
            const { scope, caller, threads } = yield* readCaller();
            if (scope.thread === undefined || caller === undefined) return yield* unavailable();
            const { projectId } = input;
            const projects = yield* ProjectService;
            const folders = yield* ManagedProjectFolders;
            const fs = yield* FileSystem.FileSystem;
            const workspace = yield* ThreadWorkspaceService;
            const limit = yield* DispatchModeLimit;
            const project = yield* projects.getById(projectId).pipe(
              Effect.tapError((error) =>
                Effect.logWarning("thread-project-move.project-read-failed", { projectId, error }),
              ),
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Could not read the destination project.",
                  }),
              ),
              Effect.map(Option.getOrUndefined),
            );
            if (
              project === undefined ||
              project.archivedAt != null ||
              (yield* folders.isScratchProject(projectId))
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Choose an available named project on this machine.",
              });
            }
            const present = yield* fs.stat(project.workspaceRoot).pipe(
              Effect.map((stat) => stat.type === "Directory"),
              Effect.orElseSucceed(() => false),
            );
            if (!present) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `The destination directory is unavailable: ${project.workspaceRoot}`,
              });
            }

            const target = { type: "project", projectId } as const;
            const results = yield* Effect.forEach(
              [...new Set(input.threadIds ?? [caller.id])],
              (threadId) =>
                Effect.gen(function* () {
                  const runId = threadId === caller.id ? caller.activeRunId : null;
                  if (runId === null) {
                    yield* workspace.moveWorkspace({ threadId, target });
                    return { threadId, status: "moved" } as const;
                  }
                  const refusal = threadWorkspaceMoveRefusal(caller);
                  if (refusal !== null) {
                    return { threadId, status: "failed", message: refusal } as const;
                  }
                  const expectedWorkspace = {
                    projectId: caller.projectId,
                    worktreePath: caller.worktreePath,
                  };
                  const move = Effect.gen(function* () {
                    const { run, timedOut } = yield* threads.waitForThread({
                      threadId,
                      projectId: caller.projectId,
                      runId,
                      timeoutMs: 24 * 60 * 60 * 1_000,
                    });
                    if (timedOut || run?.id !== runId || run.status !== "completed") return;
                    yield* workspace.moveWorkspace({
                      threadId,
                      target,
                      expectedWorkspace,
                      afterRunId: runId,
                    });
                  });
                  yield* move.pipe(
                    Effect.annotateLogs({ threadId, projectId, runId }),
                    Effect.ignoreCause({ log: true }),
                    FiberMap.run(pending, threadId),
                  );
                  return { threadId, status: "queued" } as const;
                }).pipe(
                  Effect.catch((error) =>
                    Effect.gen(function* () {
                      if (
                        limit?.refused !== undefined &&
                        (yield* Ref.get(limit.refused)) !== undefined
                      ) {
                        return yield* new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: error.message,
                        });
                      }
                      return { threadId, status: "failed", message: error.message } as const;
                    }),
                  ),
                ),
              { concurrency: 4 },
            );
            return { results };
          }),
      ),
    };
  }),
);
