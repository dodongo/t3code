import {
  ScheduledTaskError,
  type ScheduledTask,
  type MessageId,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { checkAgentWorkspace } from "../agentWorktrees/check.ts";
import { agentRunHooks, beforeAgentRun } from "../beforeAgentRun.ts";

export const scheduledRunGuard = Effect.gen(function* () {
  const hooks = yield* agentRunHooks;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const checkWorkspace = checkAgentWorkspace({ request: "explicit" }).pipe(Effect.asVoid);
  return Effect.fn("mcp.checkScheduledRun")(
    function* (active: ScheduledTask) {
      const { threadId } = active;
      if (threadId === null) {
        if (active.createdBy !== "agent" && active.workspaceStrategy.type === "worktree")
          yield* checkWorkspace;
      } else if (Option.isSome(hooks)) {
        const { thread } = yield* threads.getThreadRecords(threadId, []);
        const { delegationProfile: profile } = thread;
        yield* beforeAgentRun(hooks, {
          kind: "scheduledRunNow",
          targetThreadId: threadId,
          parentThreadId: thread.lineage.parentThreadId,
          ...(profile === undefined ? {} : { profile }),
        });
      }
    },
    Effect.mapError((cause) => new ScheduledTaskError({ message: cause.message, cause })),
  );
});

export const guardAgentThreadRun = Effect.fnUntraced(function* (
  kind: "queuePromote" | "attachmentSend",
  thread: Pick<OrchestrationV2ThreadProjection["thread"], "id" | "lineage" | "delegationProfile">,
) {
  const { delegationProfile: profile } = thread;
  yield* beforeAgentRun(yield* agentRunHooks, {
    kind,
    targetThreadId: thread.id,
    parentThreadId: thread.lineage.parentThreadId,
    ...(profile === undefined ? {} : { profile }),
  });
});

export const checkLaunchWorkspace = Effect.fnUntraced(function* <E>(input: {
  readonly workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
  readonly replaying: boolean;
  readonly hasMessage: boolean;
  readonly messageId: MessageId;
  readonly loadRuns: () => Effect.Effect<
    { readonly runs: OrchestrationV2ThreadProjection["runs"] },
    E
  >;
}) {
  const { workspaceStrategy, replaying, hasMessage, messageId } = input;
  if (workspaceStrategy?.type === "worktree" && (!replaying || hasMessage))
    yield* checkAgentWorkspace({ request: "explicit" }).pipe(
      Effect.catch((refusal) =>
        replaying
          ? input
              .loadRuns()
              .pipe(
                Effect.flatMap(({ runs }) =>
                  runs.some(
                    (run) =>
                      run.userMessageId === messageId &&
                      run.workspacePreparation?.type === "worktree",
                  )
                    ? Effect.void
                    : Effect.fail(refusal),
                ),
              )
          : Effect.fail(refusal),
      ),
    );
});
