import {
  ModelSelection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  ProviderSetupError,
  type TurnItemId,
} from "@t3tools/contracts";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import {
  ProviderAdapterOpenSessionError,
  ProviderAdapterEnsureThreadError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import {
  ProviderAdapterRegistryV2,
  ProviderAdapterRegistryLookupError,
} from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ProviderSessionOpenError } from "../../orchestration-v2/ProviderSessionManager.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { taskTimeLimitSeconds } from "../delegatedTaskTime.ts";
import { timeLimitNotice } from "../DelegatedTaskTimeLimitReactor.ts";
import type { ForkHooks } from "../ForkHooks.ts";
import { makeProfileRoutes, profileSettingsKey } from "../mcp/profileRoutes.ts";
import { makeWorkspaceModels } from "../mcp/workspaceModels.ts";

const sameSelection = Schema.toEquivalence(ModelSelection);
const sessionFailed = Schema.is(ProviderSessionOpenError);
const ensureFailed = Schema.is(ProviderAdapterEnsureThreadError);
const openFailed = Schema.is(ProviderAdapterOpenSessionError);
const setupFailed = Schema.is(ProviderSetupError);
const missingAdapter = Schema.is(ProviderAdapterRegistryLookupError);

export const makeProfileFallback = Effect.fnUntraced(function* (
  unavailable: ForkHooks["Service"]["profileUnavailable"],
) {
  const registry = Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry));
  const projects = yield* ProjectService;
  const adapters = yield* ProviderAdapterRegistryV2;
  const server = yield* ServerSettingsService;
  const store = yield* ProjectionStoreV2;
  const ids = yield* IdAllocatorV2;
  const sink = yield* EventSinkV2;
  const routes = makeProfileRoutes(adapters, unavailable);
  return Effect.fn("ProfileFallback.advance")(function* (input: {
    readonly run: OrchestrationV2Run;
    readonly attempt: OrchestrationV2RunAttempt;
    readonly interrupt: { readonly requestId: TurnItemId; readonly resultId: TurnItemId };
    readonly refusal: Error;
    readonly cwd: string | undefined;
  }) {
    const { run, attempt, refusal, cwd } = input;
    const launch = run.profileLaunch;
    if (
      !registry ||
      !launch ||
      run.ordinal !== 1 ||
      attempt.status !== "pending" ||
      attempt.providerTurnId !== null
    )
      return false;
    if (sessionFailed(refusal)) {
      const { cause } = refusal;
      if (
        !missingAdapter(cause) &&
        !(
          openFailed(cause) &&
          (cause.requiresSignIn ||
            (setupFailed(cause.cause) && cause.cause.operation === "runtime"))
        )
      )
        return false;
    } else if (!(ensureFailed(refusal) && refusal.selectionRefused)) return false;

    const { threadId } = run;
    const child = yield* store.getThreadRecords(threadId, [
      "contextTransfers",
      "providerThreads",
      "nodes",
      "messages",
      "providerTurns",
    ]);
    const { thread } = child;
    const profileName = thread.delegationProfile;
    const spawn = child.contextTransfers.find(
      (transfer) =>
        transfer.type === "subagent_spawn" &&
        transfer.targetRunId === run.id &&
        transfer.targetThreadId === threadId,
    );
    const current = child.providerThreads.find((record) => record.id === attempt.providerThreadId);
    const root = child.nodes.find((node) => node.id === attempt.rootNodeId);
    const message = child.messages.find((entry) => entry.id === run.userMessageId);
    if (
      !profileName ||
      thread.deletedAt != null ||
      thread.lineage.relationshipToParent !== "subagent" ||
      !spawn?.sourcePoint.turnItemId ||
      spawn.sourceThreadId !== thread.lineage.parentThreadId ||
      !sameSelection(thread.modelSelection, run.modelSelection) ||
      !current ||
      current.nativeThreadRef !== null ||
      current.forkedFrom !== null ||
      current.handoffIds.length > 0 ||
      child.providerTurns.length > 0 ||
      !root ||
      root.status !== "pending" ||
      message?.createdBy !== "agent"
    )
      return false;
    const parentId = spawn.sourceThreadId;
    const parent = yield* store.getThreadRecords(parentId, ["subagents"], {
      subagentChildThreadIds: [threadId],
    });
    const taskItem = yield* store.getTurnItem({
      threadId: parentId,
      itemId: spawn.sourcePoint.turnItemId,
    });
    if (
      taskItem?.type !== "subagent" ||
      taskItem.status !== "running" ||
      taskItem.childThreadId !== threadId ||
      parent.thread.deletedAt != null
    )
      return false;
    const task = parent.subagents.find((entry) => entry.id === taskItem.subagentId);
    if (
      !task?.runId ||
      task.status !== "running" ||
      task.origin !== "app_owned" ||
      !task.modelSelection ||
      !sameSelection(task.modelSelection, run.modelSelection)
    )
      return false;
    const userItem = yield* store.getTurnItem({
      threadId,
      itemId: ids.derive.userTurnItem({ messageId: message.id }),
    });
    if (userItem?.type !== "user_message") return false;
    const settings = yield* server.getSettings;
    const profile = settings.delegation.profiles[profileName];
    if (
      !profile ||
      profileSettingsKey(settings, profileName) !== launch.settingsKey ||
      launch.preference >= (profile.fallbacks?.length ?? 0) ||
      runtimeModeRank(thread.runtimeMode) > runtimeModeRank(parent.thread.runtimeMode)
    )
      return false;
    const { workspaceCatalog } = makeWorkspaceModels(projects, registry);
    const now = yield* DateTime.now;
    const resolved = yield* routes({
      profileName,
      profile: { ...profile, deniedSkills: thread.deniedSkills ?? [] },
      settings,
      parent: child,
      catalog: workspaceCatalog(yield* registry.getProviders, { cwd }),
      adapters: new Set(yield* adapters.list()),
      runtimeMode: thread.runtimeMode,
      requestedRuntimeMode: launch.fixedMode ? thread.runtimeMode : undefined,
      after: {
        ...launch,
        refused: [
          ...launch.refused,
          { selection: run.modelSelection, at: DateTime.formatIso(now) },
        ],
      },
    }).pipe(Effect.result);
    if (resolved._tag === "Failure" || !resolved.success.profileLaunch) return false;
    const { modelSelection, runtimeMode, profileLaunch } = resolved.success;
    const providerInstanceId = modelSelection.instanceId;
    const adapter = yield* adapters.get(providerInstanceId);
    const driver = adapter.driver;
    const attemptOrdinal = attempt.attemptOrdinal + 1;
    const activeAttemptId = ids.derive.runAttempt({ runId: run.id, attemptOrdinal });
    const providerThreadId = ids.derive.pendingProviderThread({
      driver,
      attemptId: activeAttemptId,
    });
    const providerSessionId = yield* ids.allocate.providerSession({ threadId, providerInstanceId });
    const timeLimitSeconds = taskTimeLimitSeconds(profile, modelSelection, launch.requestedSeconds);
    const notice = (seconds: number | undefined) =>
      seconds === undefined ? "" : `\n\n${timeLimitNotice(seconds, settings.delegation)}`;
    const previous = notice(message.timeLimitSeconds);
    if (!message.text.endsWith(previous)) return false;
    const text =
      message.text.slice(0, message.text.length - previous.length) + notice(timeLimitSeconds);
    const base = { threadId, runId: run.id, nodeId: root.id, providerInstanceId, occurredAt: now };
    const source = { ...base, threadId: parentId, runId: task.runId, nodeId: task.id };
    const changes = [
      {
        ...base,
        type: "run-attempt.updated",
        providerInstanceId: run.providerInstanceId,
        payload: { ...attempt, status: "superseded", completedAt: now },
      },
      {
        ...base,
        type: "provider-thread.updated",
        providerInstanceId: run.providerInstanceId,
        payload: { ...current, status: "closed", updatedAt: now },
      },
      {
        ...base,
        type: "provider-thread.updated",
        payload: {
          ...current,
          id: providerThreadId,
          providerInstanceId,
          driver,
          providerSessionId,
          status: "active",
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        ...base,
        type: "thread.provider-switched",
        payload: {
          ...thread,
          modelSelection,
          runtimeMode,
          activeProviderThreadId: providerThreadId,
          updatedAt: now,
        },
      },
      {
        ...base,
        type: "context-transfer.updated",
        payload: { ...spawn, targetProviderInstanceId: providerInstanceId, updatedAt: now },
      },
      {
        ...base,
        type: "run.updated",
        payload: {
          ...run,
          providerInstanceId,
          modelSelection,
          profileLaunch,
          providerThreadId,
          activeAttemptId,
        },
      },
      {
        ...base,
        type: "run-attempt.created",
        payload: {
          ...attempt,
          id: activeAttemptId,
          attemptOrdinal,
          providerInstanceId,
          providerThreadId,
          reason: "retry",
        },
      },
      { ...base, type: "node.updated", payload: { ...root, providerThreadId } },
      {
        ...base,
        type: "message.updated",
        payload: { ...message, timeLimitSeconds, text, updatedAt: now },
      },
      {
        ...base,
        type: "turn-item.updated",
        payload: { ...userItem, providerThreadId, text, updatedAt: now },
      },
      {
        ...source,
        type: "subagent.updated",
        payload: {
          ...task,
          driver,
          providerInstanceId,
          modelSelection,
          model: modelSelection.model,
          updatedAt: now,
        },
      },
      {
        ...source,
        type: "turn-item.updated",
        payload: { ...taskItem, driver, providerInstanceId, updatedAt: now },
      },
    ] as const;
    const events = yield* Effect.forEach(changes, (event) =>
      ids.allocate
        .event({ threadId: event.threadId })
        .pipe(Effect.map((id): OrchestrationV2DomainEvent => ({ ...event, id }))),
    );
    return (yield* sink.writeIfRunCurrent({
      threadId,
      runId: run.id,
      activeAttemptId: attempt.id,
      expectedStatus: "starting",
      unlessInterruptRequested: input.interrupt,
      events,
    })).committed;
  });
});
