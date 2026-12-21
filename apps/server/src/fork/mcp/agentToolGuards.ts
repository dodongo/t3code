import {
  ScheduledTaskError,
  OrchestratorMcpFailure,
  ThreadId,
  type OrchestratorMcpThreadDetail,
  type EnvironmentId,
  type ScheduledTask,
  type MessageId,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { isMainThread, type DelegationThread } from "./delegationAccess.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { checkAgentWorkspace } from "../agentWorktrees/check.ts";
import { agentRunHooks, beforeAgentRun } from "../beforeAgentRun.ts";

export const makeDelegationRestriction = (hooks: Option.Option<ForkHooks["Service"]>) => {
  const mainOrchestrator = Option.getOrUndefined(hooks)?.mainOrchestrator;
  return Effect.fnUntraced(function* (caller: ThreadId | DelegationThread | undefined) {
    if (!mainOrchestrator || caller === undefined) return undefined;
    if (typeof caller !== "string" && !isMainThread(caller)) {
      return "Only main threads can delegate tasks.";
    }
    if ((yield* mainOrchestrator) === (typeof caller === "string" ? caller : caller.id)) {
      return "The main-orchestrator cannot run subagents. Use t3_thread_send or t3_thread_launch to assign a normal main session in the appropriate project and group.";
    }
    return undefined;
  });
};

export const scheduledRunGuard = Effect.gen(function* () {
  const hooks = yield* agentRunHooks;
  const restriction = yield* makeDelegationRestriction(yield* Effect.serviceOption(ForkHooks))(
    (yield* McpInvocationContext).thread?.threadId,
  );
  const threads = yield* ThreadManagement.ThreadManagementService;
  const checkWorkspace = checkAgentWorkspace({ request: "explicit" }).pipe(Effect.asVoid);
  return Effect.fn("mcp.checkScheduledRun")(
    function* (active: ScheduledTask) {
      const { threadId } = active;
      if (threadId === null) {
        if (active.createdBy !== "agent" && active.workspaceStrategy.type === "worktree")
          yield* checkWorkspace;
      } else if (restriction || Option.isSome(hooks)) {
        const { thread } = yield* threads.getThreadRecords(threadId, []);
        if (restriction && !isMainThread(thread))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: restriction,
          });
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
  thread: DelegationThread,
) {
  if (!isMainThread(thread)) {
    const caller = (yield* McpInvocationContext).thread?.threadId;
    const restriction = yield* makeDelegationRestriction(yield* Effect.serviceOption(ForkHooks))(
      caller,
    );
    if (restriction)
      return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: restriction });
  }
  const { delegationProfile: profile } = thread;
  yield* beforeAgentRun(yield* agentRunHooks, {
    kind,
    targetThreadId: thread.id,
    parentThreadId: thread.lineage.parentThreadId,
    ...(profile === undefined ? {} : { profile }),
  });
});

export const checkImportWorkspace = (input: {
  readonly worktreePath?: unknown;
  readonly bundle?: unknown;
}) =>
  input.worktreePath !== undefined || input.bundle !== undefined
    ? checkAgentWorkspace({ request: "explicit" }).pipe(Effect.asVoid)
    : Effect.void;

export const forwardedToolGuard = Effect.gen(function* () {
  const hooks = yield* Effect.serviceOption(ForkHooks);
  const restrictionFor = makeDelegationRestriction(hooks);
  const threads = yield* ThreadManagement.ThreadManagementService;
  return (
    tool: string,
    args: Record<string, unknown>,
    caller: ThreadId | undefined,
    environmentId: EnvironmentId,
    readTarget: (
      id: ThreadId,
    ) => Effect.Effect<
      Pick<OrchestratorMcpThreadDetail, "parentThreadId" | "delegatedFrom" | "workflowStep">,
      OrchestratorMcpFailure
    >,
  ) => {
    if (
      caller !== undefined &&
      (tool === "t3_thread_send" ||
        tool === "t3_thread_send_attachments" ||
        (tool === "t3_queue" && args.action === "promote_to_steer"))
    ) {
      return Effect.gen(function* () {
        const restriction = yield* restrictionFor(caller);
        if (!restriction) return;
        const { subagents } = yield* threads.getThreadRecords(caller, ["subagents"]).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Could not check the coordinator's remote tasks.", cause),
          ),
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Could not check the coordinator's remote tasks.",
              }),
          ),
        );
        const refused = new OrchestratorMcpFailure({
          code: "invalid_request",
          message: restriction,
        });
        if (
          typeof args.threadId !== "string" ||
          subagents.some(
            ({ remoteChild }) =>
              remoteChild?.environmentId === environmentId &&
              remoteChild.threadId === args.threadId,
          )
        ) {
          return yield* refused;
        }
        const target = yield* readTarget(ThreadId.make(args.threadId));
        if (target.parentThreadId !== null || target.delegatedFrom != null || target.workflowStep)
          return yield* refused;
      });
    }
    if (tool !== "t3_thread_launch" && tool !== "t3_thread_import") return Effect.void;
    const check = Effect.gen(function* () {
      if (tool === "t3_thread_import") return yield* checkImportWorkspace(args);
      if (args.delegatedFrom !== undefined || args.workflowRun !== undefined) {
        const restriction = yield* restrictionFor(caller);
        if (restriction)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: restriction,
          });
      }
      const strategy = args.workspaceStrategy;
      if (Predicate.hasProperty(strategy, "type") && strategy.type !== "root") {
        yield* checkAgentWorkspace({ request: "explicit" });
      } else if (
        strategy === undefined &&
        args.scratch !== true &&
        (yield* checkAgentWorkspace({ request: "default" })) === "root"
      ) {
        args.workspaceStrategy = { type: "root" };
      }
    });
    return Option.isSome(hooks) ? Effect.provideService(check, ForkHooks, hooks.value) : check;
  };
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
  if (workspaceStrategy?.type === "existing_worktree")
    yield* checkAgentWorkspace({ request: "explicit" });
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
