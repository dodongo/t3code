import * as NodeServices from "@effect/platform-node/NodeServices";
import { makeRelaySnooze } from "./relaySnooze.ts";
import { makeAutomationSnooze } from "./automationSnooze.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as workflowComponents from "./workflowComponents.ts";
import { makePromptWorkflows } from "./promptWorkflows.ts";
import * as ProcessRunner from "@t3tools/shared/processRunner";
import * as BitbucketServerPullRequests from "./vcs/BitbucketServerPullRequests.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { makeMainOrchestrator } from "./delegationInstructions/mainOrchestrator.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { compactCommandError, normalizeSystemNotice } from "./compactCommand.ts";
import { makeCodemodeTasks } from "./mcp/codemodeTasks.ts";
import { browserPreview } from "./browserPreview.ts";
import { makeBrowserAutomation } from "./mcp/BrowserAutomation.ts";
import { openExternalMcpTools } from "./mcp/ExternalMcpToolProvider.ts";
import { makeStopBackgroundTask } from "./orchestration/stopBackgroundTask.ts";
import { codexHistoryRejection } from "./codexHistoryRejection.ts";
import { antigravityUsageLimits } from "./antigravity/usageLimits.ts";
import { makeAntigravityPromptSampler } from "./antigravity/promptSuggestion.ts";
import { sampleClaudePrompt } from "./claude/promptSuggestion.ts";
import { makeCodexStack } from "./codexStack.ts";
import { piCodexLimits } from "./piCodexLimits.ts";
import { makeReadUsageBudget } from "./usageBudget.ts";
import { makeDeletedThreadFiles } from "./threadDeleteCleanup.ts";
import { ForkHooks, ForkRefusal } from "./ForkHooks.ts";
import * as DeviceThreadActivity from "./DeviceThreadActivity.ts";
import { DeviceClient } from "../device/DeviceClient.ts";
import { forkParked } from "../serverActivation.ts";
import { ForkReadModel } from "./ReadModel.ts";
import { allowMcpTool } from "./mcp/agentToolPolicy.ts";
import { mobileDisplay } from "./secrets/mobileDisplay.ts";
import { makeMcpAppServerAllowed } from "./mcp/mcpAppServerPolicy.ts";
import { agentWorkspace } from "./agentWorktrees/policy.ts";
import { makeRuntimeInstructions } from "./delegationInstructions/runtimeInstructions.ts";
import { beforeQueuedDelivery } from "./queueBan/queueBan.ts";
import { makeProfileFallback } from "./orchestration/ProfileFallback.ts";
import { makeProfileCooldownHooks } from "./profileCooldown/hooks.ts";
import { makeReviewLoopHooks } from "./reviewLoop/hooks.ts";

export { layer as layerUsagePricing } from "./localUsage.ts";
export { layerInlineResults } from "./mcp/inlineResults.ts";
import { layerVoice } from "./voice.ts";
import * as ComputerStream from "./ComputerStream.ts";
export const layerHttp = Layer.merge(layerVoice, ComputerStream.routeLayer);
export { makeSecretRequestDelivery } from "./secrets/SecretRequestDelivery.ts";
export const layerHostPullRequests = BitbucketServerPullRequests.layer.pipe(
  Layer.provide(ProcessRunner.layer),
);
export { layer as layerCheckpointDiffs } from "./vcs/checkpointDiffs.ts";
export { layer as layerWorktreeCreation } from "./agentWorktrees/creation.ts";

const makeLayer = (
  mainOrchestrator: Effect.Effect<ThreadId | undefined>,
  deletedThreadFiles?: ForkHooks["Service"]["deletedThreadFiles"],
  automationSnooze?: ForkHooks["Service"]["automationSnooze"],
) =>
  Layer.effect(
    ForkHooks,
    Effect.gen(function* () {
      const review = yield* makeReviewLoopHooks.pipe(Effect.orDie);
      const cooldown = yield* makeProfileCooldownHooks;
      const { getSettings } = yield* ServerSettingsService;
      const codemodeTasks = yield* makeCodemodeTasks;
      return {
        codemodeTasks,
        relaySnooze: makeRelaySnooze,
        ...(automationSnooze && { automationSnooze }),
        workflowComponents,
        promptWorkflows: yield* Effect.cached(makePromptWorkflows),
        openExternalMcpTools,
        browserPreview,
        makeBrowserAutomation,
        allowMcpTool,
        stopBackgroundTask: makeStopBackgroundTask(codemodeTasks),
        codexHistoryRejection,
        sampleClaudePrompt,
        antigravityUsageLimits,
        makeAntigravityPromptSampler,
        codexStack: yield* makeCodexStack,
        compactCommandError,
        normalizeSystemNotice,
        automaticCheckpoints: false,
        startReactors: (engine, projections) =>
          DeviceClient.pipe(
            Effect.flatMap((devices) =>
              forkParked(DeviceThreadActivity.run(engine, projections, devices)),
            ),
          ),
        piUsageLimits: piCodexLimits,
        readUsageBudget: yield* makeReadUsageBudget,
        ...(deletedThreadFiles ? { deletedThreadFiles } : {}),
        agentWorkspace,
        mobileDisplay,
        mcpAppServerAllowed: makeMcpAppServerAllowed(getSettings),
        beforeAgentRun: (input) =>
          cooldown.beforeAgentRun(input).pipe(Effect.andThen(review.beforeAgentRun(input))),
        threadSendNotice: review.threadSendNotice,
        beforeQueuedDelivery,
        profileUnavailable: cooldown.profileUnavailable,
        profileFallback: makeProfileFallback,
        mainOrchestrator,
        runtimeInstructions: makeRuntimeInstructions(getSettings, mainOrchestrator),
        profileEnvironment: (profile) =>
          getSettings.pipe(
            Effect.map(({ delegation }) =>
              Object.hasOwn(delegation.profiles, profile)
                ? delegation.profiles[profile]?.environment
                : undefined,
            ),
            Effect.mapError(
              (error) =>
                new ForkRefusal({
                  message: `Could not load delegation profile ${profile}: ${error.message}`,
                }),
            ),
          ),
      } satisfies ForkHooks["Service"];
    }),
  );

export const layerWithReadModel = makeLayer(Effect.undefined).pipe(
  Layer.provide(NodeServices.layer),
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const { current } = yield* makeMainOrchestrator(stateDir);
    return makeLayer(current, yield* makeDeletedThreadFiles, yield* makeAutomationSnooze);
  }),
).pipe(Layer.provide(Layer.mergeAll(ForkReadModel.layer, ProjectStore.layer, Scheduler.layer)));
