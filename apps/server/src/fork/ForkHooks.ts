import type {
  CommandId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2AppThreadLineage,
  OrchestrationV2CreationSource,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { PullRequestProviderApi } from "@t3tools/source-control-core/server/PullRequestProvider";
import type { compactCommandError, normalizeSystemNotice } from "./compactCommand.ts";
import type { codexHistoryRejection } from "./codexHistoryRejection.ts";
import type { makeCodemodeTasks } from "./mcp/codemodeTasks.ts";
import type { makeBrowserAutomation } from "./mcp/BrowserAutomation.ts";
import type { openExternalMcpTools } from "./mcp/ExternalMcpToolProvider.ts";
import type { makeStopBackgroundTask } from "./orchestration/stopBackgroundTask.ts";
import type { makeAntigravityPromptSampler } from "./antigravity/promptSuggestion.ts";
import type { sampleClaudePrompt } from "./claude/promptSuggestion.ts";
import type { makeCodexStack } from "./codexStack.ts";
import type { makeProfileFallback } from "./orchestration/ProfileFallback.ts";
import type { makeReadUsageBudget } from "./usageBudget.ts";
import type { makeDeletedThreadFiles } from "./threadDeleteCleanup.ts";
import type { Caller } from "../mcp/threadAccess.ts";
import type { InlineOutput } from "./mcp/inlineResults.ts";
import type { PiUsageLimits } from "@t3tools/provider-pi/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import type * as DeviceThreadActivity from "./DeviceThreadActivity.ts";
import type { AggregateOptions } from "../usage/usageAggregation.ts";
import type { DeviceClient } from "../device/DeviceClient.ts";

export class ForkRefusal extends Schema.TaggedError<ForkRefusal>()("ForkRefusal", {
  message: Schema.String,
}) {}

export class PullRequestHooks extends Context.Service<
  PullRequestHooks,
  {
    readonly get: (
      kind: SourceControlProviderKind,
      host: string,
    ) => Effect.Effect<PullRequestProviderApi | null>;
    readonly loaded: () => ReadonlyArray<PullRequestProviderApi>;
  }
>()("t3/fork/ForkHooks/PullRequestHooks") {
  static readonly current = Effect.map(Effect.serviceOption(this), Option.getOrUndefined);
}

interface ForkHooksShape {
  readonly relaySnooze?: typeof import("./relaySnooze.ts").makeRelaySnooze;
  readonly automationSnooze?: Effect.Success<
    typeof import("./automationSnooze.ts").makeAutomationSnooze
  >;
  readonly workflowComponents?: typeof import("./workflowComponents.ts");
  readonly promptWorkflows?: typeof import("./promptWorkflows.ts").makePromptWorkflows;
  readonly allowMcpTool?: (name: string) => boolean;
  readonly browserPreview?: typeof import("./browserPreview.ts").browserPreview;
  readonly makeBrowserAutomation?: typeof makeBrowserAutomation;
  readonly openExternalMcpTools?: typeof openExternalMcpTools;
  readonly profileFallback?: typeof makeProfileFallback;
  readonly stopBackgroundTask?: ReturnType<typeof makeStopBackgroundTask>;
  readonly codemodeTasks?: Effect.Success<typeof makeCodemodeTasks>;
  readonly codemodeRequest?: ReturnType<Effect.Success<typeof makeCodemodeTasks>["bind"]>;
  readonly compactCommandError?: typeof compactCommandError;
  readonly normalizeSystemNotice?: typeof normalizeSystemNotice;
  readonly codexHistoryRejection?: typeof codexHistoryRejection;
  readonly antigravityUsageLimits?: typeof import("./antigravity/usageLimits.ts").antigravityUsageLimits;
  readonly makeAntigravityPromptSampler?: typeof makeAntigravityPromptSampler;
  readonly sampleClaudePrompt?: typeof sampleClaudePrompt;
  readonly codexStack?: Effect.Success<typeof makeCodexStack>;
  readonly publishInlineResult?: (
    threadId: ThreadId,
    runId: RunId,
    output: InlineOutput,
  ) => Effect.Effect<void, OrchestratorMcpFailure>;
  readonly automaticCheckpoints?: boolean;
  readonly piUsageLimits?: PiUsageLimits["Service"];
  readonly readUsageBudget?: Effect.Success<typeof makeReadUsageBudget>;
  /** Removes a deleted thread's temp folders before its content is purged, logging failures. */
  readonly deletedThreadFiles?: Effect.Success<typeof makeDeletedThreadFiles>;
  readonly mobileDisplay?: typeof import("./secrets/mobileDisplay.ts").mobileDisplay;
  readonly mcpAppServerAllowed?: (server: string) => Effect.Effect<boolean>;
  readonly startReactors?: (
    engine: Parameters<typeof DeviceThreadActivity.run>[0],
    projections: Parameters<typeof DeviceThreadActivity.run>[1],
  ) => Effect.Effect<void, never, Scope.Scope | FileSystem.FileSystem | Path.Path | DeviceClient>;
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
  /** A notice to put above a t3_thread_send message to an agent thread, or undefined for none. */
  readonly threadSendNotice?: (input: {
    readonly targetThreadId: ThreadId;
    readonly parentThreadId: ThreadId | null;
    readonly profile?: string;
  }) => Effect.Effect<string | undefined, ForkRefusal>;
  readonly beforeQueuedDelivery: (input: {
    readonly messageId: MessageId;
    readonly creationSource: OrchestrationV2CreationSource;
    readonly threadId: ThreadId;
    readonly reason: "dispatch" | "declinedSteer";
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly handoffContinuation?: true;
    readonly serverFollowUp?: true;
  }) => Effect.Effect<void, ForkRefusal>;
  /** Why a profile should not start a run on this provider instance now, or undefined when it may. */
  readonly profileUnavailable?: (input: {
    readonly preflight?: ServerSettings["delegationPreflight"];
    readonly profile: string;
    readonly providerInstanceId: ProviderInstanceId;
    readonly model: string;
    readonly provider?: ServerProvider | undefined;
    readonly retryScope?: Scope.Scope | undefined;
  }) => Effect.Effect<string | undefined, ForkRefusal>;
  /** The variables a delegation profile sets in its sessions, or undefined for none. */
  readonly profileEnvironment?: (
    profile: string,
  ) => Effect.Effect<Readonly<Record<string, string>> | undefined, ForkRefusal>;
  readonly mainOrchestrator?: Effect.Effect<ThreadId | undefined>;
  readonly runtimeInstructions: (input: {
    readonly threadId: ThreadId;
    readonly delegationProfile?: string;
    readonly lineage: OrchestrationV2AppThreadLineage;
    readonly linkedTask?: true;
  }) => Effect.Effect<
    { readonly instructions?: string; readonly mainOrchestrator?: true } | undefined
  >;
}

export class ForkHooks extends Context.Service<ForkHooks, ForkHooksShape>()("t3/fork/ForkHooks") {
  static readonly codexStack = Effect.map(
    Effect.serviceOption(this),
    (hooks) => Option.getOrUndefined(hooks)?.codexStack,
  );
  static readonly codexStackEnforcesRuntimePolicy = (instanceId: string) =>
    Effect.map(this.codexStack, (stack) => stack !== undefined && instanceId === "codex-stack");
  static readonly inlinePublisher = Effect.fn("ForkHooks.inlinePublisher")(function* ({
    caller,
  }: Caller) {
    const publish = Option.getOrUndefined(
      yield* Effect.serviceOption(ForkHooks),
    )?.publishInlineResult;
    const runId = caller?.activeRunId;
    if (!publish || !caller || runId == null) return undefined;
    return (output: InlineOutput) => publish(caller.id, runId, output);
  });

  static readonly automaticCheckpoints = Effect.map(
    Effect.serviceOption(this),
    (hooks) => Option.getOrUndefined(hooks)?.automaticCheckpoints ?? true,
  );

  static readonly allowAgentRun = Effect.fn("ForkHooks.allowAgentRun")(() => Effect.void);

  static readonly keepAgentWorktree = () => Effect.succeed("worktree" as const);

  static readonly noop = Layer.succeed(this, {
    agentWorkspace: this.keepAgentWorktree,
    beforeAgentRun: this.allowAgentRun,
    beforeQueuedDelivery: Effect.fn("ForkHooks.beforeQueuedDelivery")(() => Effect.void),
    runtimeInstructions: Effect.fn("ForkHooks.runtimeInstructions")(() => Effect.undefined),
  });
}

export const UsageDefaultRate = Context.Reference<AggregateOptions["defaultRate"]>(
  "t3/fork/UsageDefaultRate",
  { defaultValue: () => undefined },
);

export const ProfileLaunch = Context.Reference<
  | {
      readonly commandId: CommandId;
      readonly launch: NonNullable<OrchestrationV2Run["profileLaunch"]>;
    }
  | undefined
>("t3/fork/ProfileLaunch", { defaultValue: () => undefined });

export const RecoveringResults = Context.Reference<boolean>("t3/fork/RecoveringResults", {
  defaultValue: () => false,
});

export const SteerQueueFallback = Context.Reference<boolean>("t3/fork/SteerQueueFallback", {
  defaultValue: () => false,
});
