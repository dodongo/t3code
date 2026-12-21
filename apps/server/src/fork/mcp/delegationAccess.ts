import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { McpSchema } from "effect/ai";
import { McpInvocationContext, type McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { ForkHooks } from "../ForkHooks.ts";

export type DelegationThread = Pick<
  OrchestrationV2AppThread,
  "id" | "lineage" | "delegationProfile" | "delegatedFrom"
>;

export const isMainThread = (thread: DelegationThread) =>
  thread.delegationProfile === undefined &&
  isListedThreadLineage(thread.lineage) &&
  !isDelegatedAppThread(thread);

export const delegationRole = Effect.fnUntraced(function* (
  hooks: Option.Option<ForkHooks["Service"]>,
  projections: Option.Option<ProjectionStoreV2["Service"]>,
  caller: McpInvocationScope["thread"],
) {
  const coordinator = Option.getOrUndefined(hooks)?.mainOrchestrator;
  if (!coordinator || !caller) return {};
  const thread =
    caller.subagent || Option.isNone(projections)
      ? undefined
      : yield* projections.value
          .getThread(caller.threadId)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Cannot verify delegation role.", error).pipe(Effect.as(undefined)),
            ),
          );
  if (!thread || !isMainThread(thread)) return { delegationRole: "participant" as const };
  return {
    delegationRole:
      (yield* coordinator) === thread.id ? ("coordinator" as const) : ("main" as const),
  };
});

const startsWork = new Set([
  "delegate_task",
  "create_threads",
  "t3_thread_launch",
  "schedule_task",
  "run_scheduled_task_now",
]);

export const delegationAnnotations = (name: string, annotations: Context.Context<never>) => {
  if (!startsWork.has(name)) return annotations;
  const enabled = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
  return Context.add(annotations, McpSchema.EnabledWhen, (client) => {
    const fiber = Fiber.getCurrent();
    const role =
      fiber && Context.getOrUndefined(fiber.context, McpInvocationContext)?.delegationRole;
    return (
      role !== "participant" &&
      !(role === "coordinator" && name === "delegate_task") &&
      (enabled?.(client) ?? true)
    );
  });
};
