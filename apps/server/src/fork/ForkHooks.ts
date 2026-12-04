import type {
  MessageId,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2CreationSource,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class ForkRefusal extends Schema.TaggedError<ForkRefusal>()("ForkRefusal", {
  message: Schema.String,
}) {}

interface ForkHooksShape {
  readonly agentWorkspace: (input: {
    readonly request: "explicit" | "default";
    readonly profile?: string;
  }) => Effect.Effect<"worktree" | "root", ForkRefusal>;
  readonly beforeAgentRun: (input: {
    readonly kind:
      | "send"
      | "delegateReuse"
      | "delegateReplace"
      | "attachmentSend"
      | "queuePromote"
      | "scheduledRunNow";
    readonly targetThreadId: ThreadId;
    readonly parentThreadId: ThreadId | null;
    readonly profile?: string;
  }) => Effect.Effect<void, ForkRefusal>;
  readonly steerOnly?: (messageId: MessageId) => boolean;
  readonly beforeQueuedDelivery: (input: {
    readonly creationSource: OrchestrationV2CreationSource;
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly reason: "dispatch" | "declinedSteer";
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly handoffContinuation?: true;
    readonly serverFollowUp?: true;
  }) => Effect.Effect<void, ForkRefusal>;
  readonly runtimeInstructions: (input: {
    readonly threadId: ThreadId;
    readonly delegationProfile?: string;
    readonly lineage: OrchestrationV2AppThreadLineage;
  }) => Effect.Effect<string | undefined>;
}

export class ForkHooks extends Context.Service<ForkHooks, ForkHooksShape>()("t3/fork/ForkHooks") {
  static readonly allowAgentRun = Effect.fn("ForkHooks.allowAgentRun")(() => Effect.void);

  static readonly keepAgentWorktree = () => Effect.succeed("worktree" as const);

  static readonly noop = Layer.succeed(this, {
    agentWorkspace: this.keepAgentWorktree,
    beforeAgentRun: this.allowAgentRun,
    beforeQueuedDelivery: Effect.fn("ForkHooks.beforeQueuedDelivery")(() => Effect.void),
    runtimeInstructions: Effect.fn("ForkHooks.runtimeInstructions")(() => Effect.undefined),
  });
}

export const SteerQueueFallback = Context.Reference<boolean>("t3/fork/SteerQueueFallback", {
  defaultValue: () => false,
});
