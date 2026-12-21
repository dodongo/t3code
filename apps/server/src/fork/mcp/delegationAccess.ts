import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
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

export const makeDelegationRole = Effect.fnUntraced(function* (
  hooks: Option.Option<ForkHooks["Service"]>,
  projections: Option.Option<ProjectionStoreV2["Service"]>,
) {
  const coordinator = Option.getOrUndefined(hooks)?.mainOrchestrator;
  let designated: ThreadId | undefined;
  const mains = yield* Cache.makeWith(
    (id: ThreadId) =>
      Option.isNone(projections)
        ? Effect.succeed(false)
        : projections.value.getThread(id).pipe(Effect.map(isMainThread)),
    {
      capacity: 1_000,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  return Effect.fnUntraced(function* (caller: McpInvocationScope["thread"]) {
    if (!coordinator || !caller) return {};
    const main =
      !caller.subagent &&
      (yield* Cache.get(mains, caller.threadId).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Cannot verify delegation role.", error).pipe(Effect.as(false)),
        ),
      ));
    if (!main) return { delegationRole: "participant" as const };
    designated ??= yield* coordinator;
    return {
      delegationRole: designated === caller.threadId ? ("coordinator" as const) : ("main" as const),
    };
  });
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
