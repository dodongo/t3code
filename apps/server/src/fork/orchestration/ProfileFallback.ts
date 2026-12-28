import {
  OrchestrationV2DeniedSkills,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import {
  ProviderAdapterOpenSessionError,
  ProviderAdapterEnsureThreadError,
  ProviderAdapterProtocolError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { modelSelectionsEqual } from "@t3tools/shared/model";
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

const sameSkills = Schema.toEquivalence(OrchestrationV2DeniedSkills);
const sessionFailed = Schema.is(ProviderSessionOpenError);
const ensureFailed = Schema.is(ProviderAdapterEnsureThreadError);
const openFailed = Schema.is(ProviderAdapterOpenSessionError);
const protocolFailed = Schema.is(ProviderAdapterProtocolError);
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
  const { resolvePreferences } = makeProfileRoutes(adapters, unavailable, (threadId) =>
    store.getThread(threadId).pipe(
      Effect.map((thread) => ({ thread })),
      Effect.mapError(
        ({ message }) => new OrchestratorMcpFailure({ code: "orchestration_error", message }),
      ),
    ),
  );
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
    const runtimeUnavailable = (cause: unknown) =>
      setupFailed(cause) &&
      cause.operation === "runtime" &&
      cause.instanceId === run.providerInstanceId;
    if (sessionFailed(refusal)) {
      if (refusal.instanceId !== run.providerInstanceId) return false;
      const { cause } = refusal;
      if (missingAdapter(cause)) {
        if (cause.instanceId !== run.providerInstanceId) return false;
      } else if (openFailed(cause)) {
        if (
          cause.providerSessionId !== refusal.providerSessionId ||
          (!cause.requiresSignIn && !runtimeUnavailable(cause.cause))
        )
          return false;
      } else if (!protocolFailed(cause) || !runtimeUnavailable(cause.cause)) return false;
    } else if (
      !ensureFailed(refusal) ||
      refusal.threadId !== run.threadId ||
      (!refusal.selectionRefused && !runtimeUnavailable(refusal.cause))
    )
      return false;

    const { threadId } = run;
    const initial = yield* store.getThread(threadId);
    const profileName = initial.delegationProfile;
    if (!profileName || initial.deletedAt != null || initial.archivedAt != null) return false;
    const { settings, problem } = yield* server.getSettingsSnapshot;
    const profile = settings.delegation.profiles[profileName];
    if (
      Option.isSome(problem) ||
      !profile ||
      profileSettingsKey(settings, profileName) !== launch.settingsKey ||
      initial.lineage.relationshipToParent !== "subagent" ||
      initial.lineage.parentThreadId === null
    )
      return false;
    const caller = yield* store.findThread(initial.lineage.parentThreadId);
    if (!caller || caller.deletedAt != null || caller.projectId !== initial.projectId) return false;
    const { workspaceCatalog } = makeWorkspaceModels(projects, registry);
    const refusedAt = yield* DateTime.now;
    const resolved = yield* resolvePreferences({
      profileName,
      profile: { ...profile, deniedSkills: initial.deniedSkills ?? [] },
      settings,
      parent: { thread: caller },
      catalog: workspaceCatalog(yield* registry.getProviders, { cwd }),
      quotaRetry: yield* Effect.scope,
      adapters: new Set(yield* adapters.list()),
      runtimeMode: initial.runtimeMode,
      requestedRuntimeMode: launch.fixedMode ? initial.runtimeMode : undefined,
      after: {
        ...launch,
        refused: [
          ...launch.refused,
          { selection: run.modelSelection, at: DateTime.formatIso(refusedAt) },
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

    const rebind = Effect.gen(function* () {
      const child = yield* store.getThreadRecords(threadId, [
        "contextTransfers",
        "providerThreads",
        "nodes",
        "messages",
        "runs",
        "attempts",
        "providerTurns",
      ]);
      const { thread } = child;
      const starting = child.runs.find((entry) => entry.id === run.id);
      const pending = child.attempts.find((entry) => entry.id === attempt.id);
      if (
        !starting ||
        !pending ||
        pending.status !== "pending" ||
        pending.providerTurnId !== null ||
        !modelSelectionsEqual(starting.modelSelection, run.modelSelection) ||
        thread.archivedAt != null ||
        thread.activeProviderThreadId !== attempt.providerThreadId ||
        thread.delegationProfile !== profileName ||
        thread.projectId !== initial.projectId ||
        thread.runtimeMode !== initial.runtimeMode ||
        thread.interactionMode !== initial.interactionMode ||
        thread.worktreePath !== initial.worktreePath ||
        !sameSkills(thread.deniedSkills ?? [], initial.deniedSkills ?? [])
      )
        return false;
      const spawn = child.contextTransfers.find(
        (transfer) =>
          transfer.type === "subagent_spawn" &&
          transfer.targetRunId === run.id &&
          transfer.targetThreadId === threadId,
      );
      const current = child.providerThreads.find(
        (record) => record.id === attempt.providerThreadId,
      );
      const root = child.nodes.find((node) => node.id === attempt.rootNodeId);
      const message = child.messages.find((entry) => entry.id === run.userMessageId);
      if (
        thread.deletedAt != null ||
        thread.lineage.relationshipToParent !== "subagent" ||
        !spawn?.sourcePoint.turnItemId ||
        spawn.sourceThreadId !== thread.lineage.parentThreadId ||
        !modelSelectionsEqual(thread.modelSelection, run.modelSelection) ||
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
        runtimeModeRank(runtimeMode) > runtimeModeRank(parent.thread.runtimeMode) ||
        parent.thread.deletedAt != null
      )
        return false;
      const task = parent.subagents.find((entry) => entry.id === taskItem.subagentId);
      if (
        !task?.runId ||
        task.status !== "running" ||
        task.origin !== "app_owned" ||
        !task.modelSelection ||
        !modelSelectionsEqual(task.modelSelection, run.modelSelection)
      )
        return false;
      const userItem = yield* store.getTurnItem({
        threadId,
        itemId: ids.derive.userTurnItem({ messageId: message.id }),
      });
      if (userItem?.type !== "user_message") return false;
      const now = yield* DateTime.now;
      const timeLimitSeconds = taskTimeLimitSeconds(
        profile,
        modelSelection,
        launch.requestedSeconds,
      );
      const notice = (seconds: number | undefined) =>
        seconds === undefined ? "" : `\n\n${timeLimitNotice(seconds, settings.delegation)}`;
      const previous = notice(message.timeLimitSeconds);
      if (!message.text.endsWith(previous)) return false;
      const text =
        message.text.slice(0, message.text.length - previous.length) + notice(timeLimitSeconds);
      const base = {
        threadId,
        runId: run.id,
        nodeId: root.id,
        providerInstanceId,
        occurredAt: now,
      };
      const source = { ...base, threadId: parentId, runId: task.runId, nodeId: task.id };
      const changes = [
        {
          ...base,
          type: "run-attempt.updated",
          providerInstanceId: run.providerInstanceId,
          payload: { ...pending, status: "superseded", completedAt: now },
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
            providerInstanceId,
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
            ...starting,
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
            ...pending,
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
    return yield* server.withSettingsSnapshot((latest) =>
      profileSettingsKey(latest, profileName) === launch.settingsKey &&
      resolveProjectProviderInstanceEnabled(latest, initial.projectId, providerInstanceId)
        ? sink.withProviderBatch(rebind)
        : Effect.succeed(false),
    );
  }, Effect.scoped);
});
