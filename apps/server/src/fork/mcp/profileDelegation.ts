import {
  DelegationSettings,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
  resolveProjectProviderInstanceEnabled,
  type CommandId,
  type NodeId,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpTarget,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestratorMcpDelegateTaskInput,
  type ProjectId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings as Settings,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import {
  advertisedModel,
  CODEX_STACK_PROFILE_INSTANCE,
  resolveDelegationModel,
  resolveDelegationRoute,
} from "../../mcp/delegationProfiles.ts";
import { assertSameLink } from "../../mcp/linkOrigin.ts";
import {
  McpInvocationContext,
  type McpInvocationScope,
  type McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import {
  assertTargetWithinLimits,
  loadCaller as loadConfigurationCaller,
} from "../../mcp/threadAccess.ts";
import {
  DispatchModeLimit,
  type DispatchModeRefusal,
} from "../../orchestration-v2/DispatchModeLimit.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import type { OrchestratorV2DispatchResult } from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { requireSkillDenyListSupport } from "../../orchestration-v2/RuntimePolicy.ts";
import type { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { checkAgentWorkspace } from "../agentWorktrees/check.ts";
import { reviewTaskHead, evidenceProfile, isEvidenceModel } from "../reviewLoop/hooks.ts";
import { agentRunHooks, beforeAgentRun } from "../beforeAgentRun.ts";
import { ForkHooks, ProfileLaunch } from "../ForkHooks.ts";
import { makeDelegationRestriction } from "./agentToolGuards.ts";
import { codexStackRoleEnvironment } from "../codexStack.ts";
import { taskTimeLimitSeconds } from "../delegatedTaskTime.ts";
import { timeLimitNotice } from "../DelegatedTaskTimeLimitReactor.ts";
import type { makeWorkspaceModels } from "./workspaceModels.ts";

const encodeThreadSendInput = Schema.encodeEffect(
  Schema.fromJsonString(OrchestratorMcpThreadSendInput),
);

const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const delegationSettingsEqual = Schema.toEquivalence(DelegationSettings);

const selectDelegationProfileName = Effect.fnUntraced(function* (
  delegation: DelegationSettings,
  callerProfileName: string | undefined,
  requestedProfile: string | undefined,
) {
  const mainProfiles =
    delegation.mainProfiles !== undefined && callerProfileName === undefined
      ? delegation.mainProfiles
      : undefined;
  const allowedProfiles =
    callerProfileName === undefined
      ? undefined
      : delegation.profiles[callerProfileName]?.allowedProfiles;

  const profileName =
    mainProfiles === undefined && allowedProfiles === undefined
      ? requestedProfile
      : (requestedProfile ?? mainProfiles?.[0] ?? allowedProfiles?.[0]);

  if (
    mainProfiles !== undefined &&
    (profileName === undefined || !mainProfiles.includes(profileName))
  ) {
    return yield* failure(
      "invalid_request",
      `A main thread delegates only with the profiles ${mainProfiles.join(", ")}; omit profile to use ${mainProfiles[0]}.`,
    );
  }
  if (
    allowedProfiles !== undefined &&
    (profileName === undefined || !allowedProfiles.includes(profileName))
  ) {
    return yield* failure(
      "invalid_request",
      allowedProfiles.length === 0
        ? `A thread with profile ${callerProfileName} may not delegate tasks.`
        : `A thread with profile ${callerProfileName} delegates only with the profiles ${allowedProfiles.join(", ")}; omit profile to use ${allowedProfiles[0]}.`,
    );
  }
  return profileName;
});

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

export interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly slug: string;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

type MakeWorkspaceCatalog = ReturnType<typeof makeWorkspaceModels>["workspaceCatalog"];
type ThreadRecord = Pick<OrchestrationV2ThreadProjection, "thread">;
type Profile = DelegationSettings["profiles"][string];
type RestoreInterruptibility = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

export const makeProfileDelegation = Effect.fnUntraced(function* (dependencies: {
  readonly providerConstraints: (
    provider: ServerProvider | undefined,
    supportsOrchestrationV2: boolean,
  ) => ReadonlyArray<string>;
  readonly resolveTarget: (input: {
    readonly parent: ThreadRecord;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly target: OrchestratorMcpTarget;
  }) => Effect.Effect<ResolvedTarget, OrchestratorMcpFailure>;
  readonly workspaceCatalog: MakeWorkspaceCatalog;
  readonly parentWorkspaceCwd: (
    parent: ThreadRecord,
  ) => Effect.Effect<string | undefined, OrchestratorMcpFailure>;
  readonly loadOrchestrationCapableInstanceIds: () => Effect.Effect<
    ReadonlySet<ServerProvider["instanceId"]>
  >;
  readonly loadThread: (threadId: ThreadId) => Effect.Effect<ThreadRecord, OrchestratorMcpFailure>;
  readonly threadManagementFailure: (error: unknown) => OrchestratorMcpFailure;
  readonly stableCommandId: (input: {
    scope: McpInvocationScope;
    requestKey: string;
    operation: string;
  }) => CommandId;
  readonly requestKey: (clientRequestId: string | undefined) => Effect.Effect<string>;
}) {
  const {
    providerConstraints,
    resolveTarget,
    workspaceCatalog,
    parentWorkspaceCwd,
    loadOrchestrationCapableInstanceIds,
    loadThread,
    threadManagementFailure,
    stableCommandId,
    requestKey,
  } = dependencies;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const providerAdapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const { getProviders: loadProviders } = yield* ProviderRegistry.ProviderRegistry;
  const forkHooks = yield* agentRunHooks;
  const hooks = yield* Effect.serviceOption(ForkHooks);
  const profileUnavailable = Option.flatMapNullishOr(hooks, (hook) => hook.profileUnavailable);
  const delegationRestriction = makeDelegationRestriction(hooks);
  const persistentDelegationLock = yield* KeyedLock.make<ThreadId>();
  const settingsSnapshot = serverSettings.getSettingsSnapshot;
  const describeSettingsFileProblem = (
    problem: Option.Option.Value<Effect.Success<typeof settingsSnapshot>["problem"]>,
  ) => {
    const status =
      problem.runningOn === "defaults"
        ? "is running on default settings"
        : "kept the last valid settings";
    const issues = problem.issues.replace(/\.$/, "");
    return (
      `settings.json at ${problem.path} is invalid, so T3 ${status}: ${issues}. Check a fix with ` +
      `\`t3 settings check ${problem.path}\`.`
    );
  };
  const unknownDelegationProfile = (
    name: string,
    problem: Effect.Success<typeof settingsSnapshot>["problem"],
  ) =>
    failure(
      "invalid_request",
      `Unknown delegation profile ${name}.` +
        (Option.isSome(problem) ? ` ${describeSettingsFileProblem(problem.value)}` : ""),
    );
  const requireDelegationSettings = (problem: Effect.Success<typeof settingsSnapshot>["problem"]) =>
    Option.isSome(problem) && problem.value.runningOn === "defaults"
      ? failure("invalid_request", describeSettingsFileProblem(problem.value))
      : Effect.void;
  const readSettingsSnapshot = settingsSnapshot.pipe(
    Effect.catchTags({
      ServerSettingsError: () => failure("orchestration_error", "Unable to read server settings."),
    }),
  );
  const readDelegationSettings = readSettingsSnapshot.pipe(
    Effect.tap((snapshot) => requireDelegationSettings(snapshot.problem)),
  );

  const resolveProfile = Effect.fn("OrchestratorMcpService.resolveProfile")(function* (input: {
    readonly profile: Pick<Profile, "model" | "providerInstanceId" | "options">;
    readonly modelOverride?: string | undefined;
    readonly catalog: ReturnType<MakeWorkspaceCatalog>;
    readonly adapters: ReadonlySet<ServerProvider["instanceId"]>;
    readonly settings: Settings;
    readonly projectId: ProjectId | undefined;
  }) {
    const { instanceId, driver, vendor, model } = yield* resolveDelegationRoute(
      input.settings.delegation.providerByVendor,
      input.profile.model,
      input.profile.providerInstanceId,
      input.modelOverride,
    );
    if (instanceId === null) {
      return yield* failure(
        "provider_unavailable",
        `No provider instance is mapped for ${vendor}.`,
      );
    }
    const usesProfileInstance = input.profile.providerInstanceId !== undefined;
    const disabled =
      input.projectId !== undefined &&
      !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, instanceId);
    return yield* input.catalog.resolve(
      disabled ? undefined : instanceId,
      Effect.fnUntraced(function* (providers) {
        const provider = providers.find((candidate) => candidate.instanceId === instanceId);
        if (provider === undefined) {
          return yield* failure(
            "provider_unavailable",
            `Provider instance ${instanceId} is not registered.`,
          );
        }
        if (provider.driver !== driver) {
          return yield* failure(
            usesProfileInstance ? "invalid_request" : "provider_unavailable",
            usesProfileInstance
              ? `The delegation profile selects provider ${instanceId} with driver ${provider.driver}; the ${vendor} model requires ${driver}.`
              : `The ${vendor} route maps to provider ${instanceId} with driver ${provider.driver}; it requires ${driver}.`,
          );
        }
        if (disabled) {
          return yield* failure(
            "provider_unavailable",
            `Provider instance ${instanceId} is disabled for this project.`,
          );
        }
        const constraints = providerConstraints(provider, input.adapters.has(instanceId));
        if (constraints.length > 0) {
          return yield* failure(
            "provider_unavailable",
            `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
          );
        }
        const modelSelection = yield* resolveDelegationModel({
          provider,
          model,
          profile: input.profile,
        });
        return {
          modelSelection,
          slug: advertisedModel(provider, modelSelection.model)?.slug ?? modelSelection.model,
          supportedRuntimeModes: provider.supportedRuntimeModes,
        };
      }),
    );
  });

  const currentMain = Effect.fnUntraced(function* (parent: ThreadRecord) {
    let main = parent.thread;
    const visited = new Set<ThreadId>();
    while (main.lineage?.relationshipToParent === "subagent") {
      const id = main.lineage.parentThreadId;
      if (id === null || visited.has(id)) {
        return yield* failure(
          "orchestration_error",
          "Cannot trace this delegation to its main thread.",
        );
      }
      visited.add(id);
      main = (yield* loadThread(id)).thread;
    }
    return main.modelSelection;
  });

  const resolvePreferences = Effect.fn("ProfileDelegation.resolvePreferences")(function* (input: {
    readonly profileName: string;
    readonly profile: Profile;
    readonly settings: Settings;
    readonly parent: ThreadRecord | undefined;
    readonly catalog: ReturnType<MakeWorkspaceCatalog>;
    readonly adapters: ReadonlySet<ServerProvider["instanceId"]>;
    readonly main?: ReturnType<typeof currentMain> | undefined;
    readonly runtimeMode: RuntimeMode;
    readonly requestedRuntimeMode?: OrchestratorMcpDelegateTaskInput["runtimeMode"];
    readonly target?: OrchestratorMcpDelegateTaskInput["target"];
    readonly inherited?: Effect.Effect<ResolvedTarget, OrchestratorMcpFailure>;
  }) {
    const { profileName, profile, settings, parent, catalog, adapters, target } = input;
    const context = { settings, catalog, adapters, projectId: parent?.thread.projectId };
    const primary =
      input.inherited ??
      resolveProfile({
        ...context,
        profile,
        modelOverride: target?.model,
      });
    const pinned =
      target?.model !== undefined ||
      target?.thinking !== undefined ||
      target?.options !== undefined ||
      target?.providerInstanceId !== undefined ||
      target?.driverKind !== undefined;
    const last = profile.fallbacks?.at(-1) ?? profile;
    const endsWithOpus =
      last.model === "anthropic:claude-opus-5-5" && last.options?.thinking === "high";
    const useMain = profileName !== evidenceProfile && !endsWithOpus;
    const stack = profile.fallbacks?.[0];
    const terraBackups =
      !pinned &&
      input.inherited === undefined &&
      profile.model === "openai:openai-codex/gpt-6.1-terra" &&
      (profile.providerInstanceId ?? settings.delegation.providerByVendor?.openai) === "pi" &&
      profile.options?.thinking === "max" &&
      profile.fallbacks?.length === 2 &&
      stack?.providerInstanceId === CODEX_STACK_PROFILE_INSTANCE &&
      stack.model === profile.model &&
      stack.options?.thinking === "max" &&
      endsWithOpus;
    const attempts = [primary];
    if (!pinned) {
      for (const candidate of profile.fallbacks ?? []) {
        attempts.push(resolveProfile({ ...context, profile: candidate }));
      }
      if (parent !== undefined && useMain) {
        attempts.push(
          Effect.gen(function* () {
            const { instanceId, model, options } = yield* input.main ?? currentMain(parent);
            if (
              !resolveProjectProviderInstanceEnabled(settings, parent.thread.projectId, instanceId)
            ) {
              return yield* failure(
                "provider_unavailable",
                `Provider instance ${instanceId} is disabled for this project.`,
              );
            }
            return yield* catalog.resolve(instanceId, (providers) =>
              resolveTarget({
                parent,
                providers,
                target: { providerInstanceId: instanceId, model, options: options ?? [] },
              }),
            );
          }),
        );
      }
    }
    const reasons: string[] = [];
    let first: OrchestratorMcpFailure | undefined;
    for (const [index, attempt] of attempts.entries()) {
      const resolved = yield* Effect.result(
        Effect.gen(function* () {
          const candidate = yield* attempt;
          const { instanceId, model } = candidate.modelSelection;
          const { slug } = candidate;
          if (
            profileName === evidenceProfile &&
            !isEvidenceModel(candidate.modelSelection, terraBackups ? index : undefined)
          ) {
            return yield* failure(
              "model_unavailable",
              "Functional review requires GPT-6.1 Terra Max, or Opus 5.5 High after both Terra routes are unavailable.",
            );
          }
          if (
            profile.excludedModels?.some(
              (id) =>
                id === model ||
                id === slug ||
                slug.endsWith(`/${id}`) ||
                slug.endsWith(`.${id}`) ||
                (instanceId === CODEX_STACK_PROFILE_INSTANCE &&
                  (id === `openai:openai-codex/${slug}` || id === `openai-codex/${slug}`)),
            )
          ) {
            return yield* failure("model_unavailable", `Profile ${profileName} excludes ${slug}.`);
          }
          const runtimeMode = yield* resolveRuntimeMode(
            input.runtimeMode,
            input.requestedRuntimeMode,
            candidate,
          );
          if (
            instanceId === CODEX_STACK_PROFILE_INSTANCE &&
            (runtimeMode !== "full-access" ||
              (parent !== undefined && parent.thread.interactionMode !== "default"))
          ) {
            return yield* failure(
              "provider_unavailable",
              "Codex Stack delegation requires full-access runtime and default interaction mode.",
            );
          }
          if (
            instanceId === CODEX_STACK_PROFILE_INSTANCE &&
            codexStackRoleEnvironment(profileName, profile.environment, profile.deniedSkills) ===
              undefined
          ) {
            return yield* failure(
              "provider_unavailable",
              "Codex Stack delegation requires supported role and skill settings.",
            );
          }
          yield* requireSkillDenyListSupport(providerAdapters, instanceId, {
            deniedSkills: profile.deniedSkills,
            delegationProfile: profileName,
          }).pipe(
            Effect.mapError((error) =>
              failure(
                "provider_unavailable",
                error._tag === "SkillDenyListUnsupportedError"
                  ? `Provider driver ${error.driver} cannot enforce a skill deny list.`
                  : error.message,
              ),
            ),
          );
          if (Option.isSome(profileUnavailable)) {
            const reason = yield* profileUnavailable
              .value({ profile: profileName, providerInstanceId: instanceId, model })
              .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
            if (reason !== undefined) {
              return yield* failure(
                "provider_unavailable",
                `Profile ${profileName} is unavailable on ${model} (${instanceId}). ${catalog.refresh === undefined ? "Cooling down." : reason}`,
              );
            }
          }
          return { modelSelection: candidate.modelSelection, runtimeMode };
        }),
      );
      if (Result.isSuccess(resolved)) {
        const { instanceId, model } = resolved.success.modelSelection;
        const source =
          useMain && parent !== undefined && index === attempts.length - 1
            ? "current Main"
            : `fallback ${index}`;
        return {
          ...resolved.success,
          profileLaunch:
            !pinned &&
            input.inherited === undefined &&
            profile.fallbacks?.length &&
            index <= profile.fallbacks.length
              ? { preference: index }
              : undefined,
          fallbackNotice:
            index === 0
              ? undefined
              : `PROFILE FALLBACK: ${profileName} uses ${source}, ${model} (${instanceId}). ${reasons.join(" ")}`,
        };
      }
      const error = resolved.failure;
      if (error.code !== "provider_unavailable" && error.code !== "model_unavailable")
        return yield* error;
      first ??= error;
      if (!reasons.includes(error.message)) reasons.push(error.message);
    }
    return yield* failure(first?.code ?? "provider_unavailable", reasons.join(" "));
  });

  const readCapabilitySettings = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    profile: string | undefined,
  ) {
    if (scope.client?.linked === true && profile !== undefined) {
      return yield* failure(
        "invalid_request",
        "Delegation profiles are available only in the calling environment.",
      );
    }
    const { settings, problem } = yield* readDelegationSettings;
    if (profile !== undefined && !Object.hasOwn(settings.delegation.profiles, profile)) {
      return yield* unknownDelegationProfile(profile, problem);
    }
    return settings;
  });

  const listProfileCapabilities = Effect.fnUntraced(function* (context: {
    readonly restriction: string | undefined;
    readonly scope: McpInvocationScope;
    readonly settings: Settings;
    readonly profileName: string | undefined;
    readonly callerProfileName: string | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly orchestrationCapableInstanceIds: ReadonlySet<ServerProvider["instanceId"]>;
    readonly parent: ThreadRecord | undefined;
    readonly runtimeMode: RuntimeMode;
  }) {
    const {
      scope,
      settings,
      profileName,
      callerProfileName,
      providers,
      orchestrationCapableInstanceIds,
      parent,
      runtimeMode,
    } = context;
    const callerProfile =
      callerProfileName !== undefined ? settings.delegation.profiles[callerProfileName] : undefined;
    const mainProfiles =
      callerProfileName === undefined ? settings.delegation.mainProfiles : undefined;
    const allowedProfiles = callerProfile?.allowedProfiles;
    const main = parent === undefined ? undefined : yield* Effect.cached(currentMain(parent));
    const catalog = workspaceCatalog(providers);
    const profiles =
      scope.client?.linked === true
        ? undefined
        : yield* Effect.forEach(
            Object.entries(settings.delegation.profiles)
              .filter(
                ([name]) =>
                  (profileName === undefined || name === profileName) &&
                  (mainProfiles === undefined || mainProfiles.includes(name)) &&
                  (allowedProfiles === undefined || allowedProfiles.includes(name)),
              )
              .toSorted(([left], [right]) => left.localeCompare(right)),
            ([name, profile]) =>
              Effect.gen(function* () {
                const route = yield* Effect.result(
                  resolveDelegationRoute(
                    settings.delegation.providerByVendor,
                    profile.model,
                    profile.providerInstanceId,
                  ),
                );
                const result =
                  context.restriction !== undefined
                    ? { canRunChildTask: false, constraints: [context.restriction] }
                    : yield* resolvePreferences({
                        profileName: name,
                        profile,
                        parent,
                        main,
                        catalog,
                        adapters: orchestrationCapableInstanceIds,
                        settings,
                        runtimeMode,
                      }).pipe(
                        Effect.match({
                          onFailure: (error) => ({
                            canRunChildTask: false,
                            constraints: [error.message],
                          }),
                          onSuccess: ({ modelSelection, fallbackNotice }) => ({
                            canRunChildTask: true,
                            constraints: [],
                            ...(fallbackNotice === undefined
                              ? {}
                              : { selectedFallback: modelSelection }),
                          }),
                        }),
                      );
                return {
                  name,
                  model: profile.model,
                  providerInstanceId: Result.isSuccess(route)
                    ? route.success.instanceId
                    : (profile.providerInstanceId ?? null),
                  options: profile.options ?? {},
                  checkout: profile.checkout,
                  deniedSkillCount: profile.deniedSkills.length,
                  ...(profile.fallbacks === undefined ? {} : { fallbacks: profile.fallbacks }),
                  ...result,
                };
              }),
          );
    return profiles === undefined
      ? {}
      : { profiles, providerByVendor: settings.delegation.providerByVendor };
  });

  const plan = Effect.fnUntraced(function* (
    input: OrchestratorMcpDelegateTaskInput,
    environmentId: EnvironmentId | undefined,
    caller: Effect.Effect<ThreadRecord, OrchestratorMcpFailure>,
  ) {
    if (input.timeLimitSeconds !== undefined && environmentId !== undefined) {
      return yield* failure("invalid_request", "timeLimitSeconds requires a local child task.");
    }
    const remoteWithoutProfile = environmentId !== undefined && input.profile === undefined;
    const { settings, problem } = yield* remoteWithoutProfile
      ? readSettingsSnapshot
      : readDelegationSettings;
    const { thread: callerThread } = yield* caller;
    const restriction = yield* delegationRestriction(callerThread.id);
    if (restriction) return yield* failure("invalid_request", restriction);
    const callerProfileName = callerThread.delegationProfile;
    const callerProfile =
      callerProfileName === undefined ? undefined : settings.delegation.profiles[callerProfileName];
    if (
      Option.isSome(problem) &&
      input.profile !== undefined &&
      !Object.hasOwn(settings.delegation.profiles, input.profile)
    ) {
      return yield* unknownDelegationProfile(input.profile, problem);
    }
    const profileName =
      remoteWithoutProfile && callerProfileName === undefined
        ? undefined
        : yield* selectDelegationProfileName(settings.delegation, callerProfileName, input.profile);
    let profiled: { readonly profile: DelegationSettings["profiles"][string] } | undefined;
    if (profileName !== undefined) {
      if (
        input.isolation !== undefined ||
        Object.entries(input.target ?? {}).some(
          ([member, value]) => value !== undefined && member !== "model" && member !== "thinking",
        )
      ) {
        return yield* failure(
          "invalid_request",
          "With a delegation profile, omit isolation and override only target.model or target.thinking.",
        );
      }
      const profile = Object.hasOwn(settings.delegation.profiles, profileName)
        ? settings.delegation.profiles[profileName]
        : undefined;
      if (profile === undefined) {
        return yield* unknownDelegationProfile(profileName, problem);
      }
      if (profile.reviewLoop !== undefined && reviewTaskHead(input.task) === undefined) {
        return yield* failure(
          "invalid_request",
          "Start every reviewer task with # Task: <title> and put HEAD: <40-hex commit> on line 2.",
        );
      }
      const thinking = input.target?.thinking;
      profiled = {
        profile:
          thinking === undefined
            ? profile
            : { ...profile, options: { ...profile.options, thinking } },
      };
    } else if (input.target?.thinking !== undefined) {
      return yield* failure(
        "invalid_request",
        "target.thinking needs a delegation profile. Without one, set target.options.",
      );
    }
    const isolation = profiled?.profile.checkout ?? input.isolation;
    if (isolation === "worktree")
      yield* checkAgentWorkspace({
        request: "explicit",
        ...(profileName === undefined ? {} : { profile: profileName }),
      });
    return { settings, callerProfileName, callerProfile, profileName, profiled, isolation };
  });

  const persistentReuse = (context: {
    readonly input: OrchestratorMcpDelegateTaskInput;
    readonly scope: McpThreadInvocationScope;
    readonly callerProfileName: string | undefined;
    readonly childProfileName: string | undefined;
    readonly childProfile: Profile | undefined;
    readonly settings: Settings;
    readonly replay: Effect.Effect<
      Option.Option<OrchestratorV2DispatchResult>,
      OrchestratorMcpFailure
    >;
    readonly parentRun: OrchestrationV2Run;
  }) => {
    const {
      input,
      scope,
      callerProfileName,
      childProfileName,
      childProfile,
      settings,
      replay,
      parentRun,
    } = context;
    if (childProfileName === undefined || childProfile?.persistent !== true) return undefined;
    const authorizePersistentChild = Effect.fn("OrchestratorMcpService.authorizePersistentChild")(
      function* (current: OrchestrationV2ThreadShell) {
        const caller = yield* loadConfigurationCaller().pipe(
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threadManagement),
        );
        yield* assertTargetWithinLimits(caller.limits, current);
        yield* assertSameLink(caller, current);
        return caller.limits;
      },
    );
    let replacementTarget: OrchestrationV2ThreadShell | undefined;
    const check = Effect.fnUntraced(function* (locked: boolean) {
      const childIds = yield* threadManagement
        .listAppOwnedChildThreadIds(scope.thread.threadId)
        .pipe(Effect.mapError(threadManagementFailure));
      for (const childThreadId of childIds) {
        const shell = yield* threadManagement
          .getThreadShell(childThreadId)
          .pipe(Effect.mapError(threadManagementFailure));
        if (shell?.archivedAt !== null || shell.deletedAt !== null) continue;
        const { thread } = yield* loadThread(childThreadId);
        if (
          thread.delegationProfile !== childProfileName ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null
        )
          continue;

        const refresh = Effect.gen(function* () {
          const receipt = yield* replay;
          if (Option.isSome(receipt)) return receipt;
          const { settings: latest, problem } = yield* readDelegationSettings;
          const latestProfileName =
            (yield* selectDelegationProfileName(
              latest.delegation,
              callerProfileName,
              input.profile,
            )) ?? callerProfileName;
          const profile =
            latestProfileName === undefined
              ? undefined
              : latest.delegation.profiles[latestProfileName];
          if (latestProfileName !== undefined && profile === undefined && Option.isSome(problem)) {
            return yield* unknownDelegationProfile(latestProfileName, problem);
          }
          if (latestProfileName !== childProfileName || profile?.persistent !== true) {
            return yield* failure(
              "invalid_request",
              "The persistent delegation profile changed. Retry with the current profile.",
            );
          }
          const cwd = yield* parentWorkspaceCwd({ thread });
          const { modelSelection: selection, fallbackNotice } = yield* resolvePreferences({
            profileName: childProfileName,
            profile,
            settings: latest,
            parent: yield* loadThread(scope.thread.threadId),
            catalog: workspaceCatalog(yield* loadProviders, { cwd }),
            adapters: yield* loadOrchestrationCapableInstanceIds(),
            runtimeMode: thread.runtimeMode,
          });
          const outcome = yield* threadManagement
            .refreshPersistentChildSelection({
              parentThreadId: scope.thread.threadId,
              parentRun,
              profileName: childProfileName,
              validateSettings: readDelegationSettings.pipe(
                Effect.flatMap(({ settings: current }) =>
                  delegationSettingsEqual(latest.delegation, current.delegation) &&
                  resolveProjectProviderInstanceEnabled(
                    current,
                    thread.projectId,
                    selection.instanceId,
                  )
                    ? Effect.void
                    : failure(
                        "invalid_request",
                        "The delegation settings changed. Retry with the current profile.",
                      ),
                ),
              ),
              command: {
                type: "provider.switch",
                commandId: stableCommandId({
                  scope,
                  requestKey: yield* requestKey(undefined),
                  operation: "refresh-persistent-child-selection",
                }),
                threadId: childThreadId,
                modelSelection: selection,
              },
              ...(Option.isNone(forkHooks)
                ? {}
                : {
                    beforeReuse: Effect.fn("OrchestratorMcpService.beforePersistentReuse")(
                      function* (current: OrchestrationV2ThreadShell) {
                        yield* authorizePersistentChild(current);
                        yield* beforeAgentRun(forkHooks, {
                          kind: "delegateReuse",
                          targetThreadId: current.id,
                          parentThreadId: scope.thread.threadId,
                          profile: childProfileName,
                        });
                      },
                    ),
                  }),
              configure: Effect.fn("OrchestratorMcpService.configurePersistentChild")(
                function* (current, dispatch) {
                  const limits = yield* authorizePersistentChild(current);
                  const refused = yield* Ref.make<DispatchModeRefusal | undefined>(undefined);
                  yield* requireSkillDenyListSupport(providerAdapters, selection.instanceId, {
                    deniedSkills: thread.deniedSkills,
                    delegationProfile: childProfileName,
                  }).pipe(Effect.mapError((error) => failure("invalid_request", error.message)));
                  yield* dispatch.pipe(
                    Effect.provideService(DispatchModeLimit, { ...limits, refused }),
                    Effect.catch((error) =>
                      Effect.flatMap(Ref.get(refused), (refusal) =>
                        Effect.fail(
                          refusal === undefined
                            ? threadManagementFailure(error)
                            : failure(
                                refusal.mode === "runtime"
                                  ? "runtime_mode_escalation_denied"
                                  : "interaction_mode_escalation_denied",
                                `Thread ${refusal.threadId} runs in ${refusal.runtimeMode}/${refusal.interactionMode}, above this caller's limit.`,
                              ),
                        ),
                      ),
                    ),
                  );
                },
              ),
            })
            .pipe(
              Effect.mapError((error) =>
                isMcpFailure(error) ? error : threadManagementFailure(error),
              ),
            );
          if (outcome === "parent_stopped") {
            return yield* failure(
              "parent_not_active",
              "The parent run is no longer active or is stopping.",
            );
          }
          if (outcome === "gone") {
            if (!delegationSettingsEqual(settings.delegation, latest.delegation)) {
              return yield* failure(
                "invalid_request",
                "The delegation profile changed. Retry with the current profile.",
              );
            }
            replacementTarget = shell;
            return Option.none();
          }
          const followUp = yield* encodeThreadSendInput({
            threadId: childThreadId,
            message: "<follow-up task>",
            mode: "queue",
          }).pipe(Effect.orDie);
          return yield* failure(
            "invalid_request",
            `${fallbackNotice === undefined ? "" : `${fallbackNotice} `}Profile ${childProfileName} already has a child thread. Reuse it with t3_thread_send(${followUp}).`,
          );
        });
        const receipt = yield* locked
          ? refresh
          : persistentDelegationLock.withLock(scope.thread.threadId, refresh);
        if (Option.isSome(receipt)) return receipt;
      }
      return Option.none();
    });
    const dispatchGuarded = (
      dispatch: Effect.Effect<OrchestratorV2DispatchResult, OrchestratorMcpFailure>,
      restore: RestoreInterruptibility,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* restore(persistentDelegationLock.acquireScoped(scope.thread.threadId));
          const receipt = yield* restore(check(true));
          if (Option.isSome(receipt)) return receipt.value;
          if (replacementTarget !== undefined && Option.isSome(forkHooks)) {
            const replayed = yield* restore(replay);
            if (Option.isSome(replayed)) return replayed.value;
            yield* restore(authorizePersistentChild(replacementTarget));
            yield* restore(
              beforeAgentRun(forkHooks, {
                kind: "delegateReplace",
                targetThreadId: replacementTarget.id,
                parentThreadId: scope.thread.threadId,
                profile: childProfileName,
              }),
            );
          }
          return yield* dispatch;
        }),
      );
    return { check, dispatchGuarded };
  };

  const profileDriftNotice = Effect.fnUntraced(
    function* (thread: ThreadRecord["thread"]) {
      const { delegationProfile, modelSelection } = thread;
      if (delegationProfile == null) return undefined;
      const settings = yield* serverSettings.getSettings;
      const profile = settings.delegation.profiles[delegationProfile];
      if (profile?.persistent !== true) return;
      const { modelSelection: route } = yield* resolvePreferences({
        profileName: delegationProfile,
        profile,
        settings,
        parent: { thread },
        catalog: workspaceCatalog(yield* loadProviders),
        adapters: yield* loadOrchestrationCapableInstanceIds(),
        runtimeMode: thread.runtimeMode,
      });
      if (route.instanceId === modelSelection.instanceId && route.model === modelSelection.model)
        return;
      const old = `${modelSelection.model} (${modelSelection.instanceId})`;
      const next = `${route.model} (${route.instanceId})`;
      return `This child runs ${old}; its profile now uses ${next}. Call delegate_task with profile ${delegationProfile} to switch it.`;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const prepareThreadSend = Effect.fnUntraced(function* (
    target: ThreadRecord,
    input: OrchestratorMcpThreadSendInput,
    commandId: CommandId,
    senderThreadId: ThreadId | undefined,
  ) {
    const { delegationProfile: profile, lineage } = target.thread;
    const parentSend =
      lineage.relationshipToParent === "subagent" && lineage.parentThreadId === senderThreadId;
    if (input.timeLimitSeconds !== undefined && !parentSend) {
      return yield* failure(
        "invalid_request",
        "Only the parent can set timeLimitSeconds for a local child.",
      );
    }
    const hasReceipt =
      input.clientRequestId === undefined
        ? Effect.succeed(false)
        : yield* Effect.cached(threadManagement.hasReceipt(commandId));
    if (lineage.relationshipToParent === "subagent") {
      const restriction = yield* delegationRestriction(senderThreadId);
      if (restriction && !(yield* hasReceipt))
        return yield* failure("invalid_request", restriction);
    }
    const delegation =
      (profile === undefined && input.timeLimitSeconds === undefined) || (yield* hasReceipt)
        ? undefined
        : (yield* readDelegationSettings).settings.delegation;
    const run = {
      targetThreadId: input.threadId,
      parentThreadId: target.thread.lineage.parentThreadId,
      ...(profile === undefined ? {} : { profile }),
    };
    yield* beforeAgentRun(forkHooks, { kind: "send", ...run }, hasReceipt);
    const sendNotice =
      delegation !== undefined && Option.isSome(forkHooks)
        ? yield* (forkHooks.value.threadSendNotice?.(run) ?? Effect.undefined).pipe(
            Effect.mapError(
              ({ message }) => new OrchestratorMcpFailure({ code: "invalid_request", message }),
            ),
          )
        : undefined;
    const timeLimitSeconds = parentSend
      ? taskTimeLimitSeconds(
          profile === undefined ? undefined : delegation?.profiles[profile],
          target.thread.modelSelection,
          input.timeLimitSeconds,
        )
      : undefined;
    const notices: Array<string> = [];
    if (
      delegation !== undefined &&
      timeLimitSeconds !== undefined &&
      (sendNotice === undefined || input.timeLimitSeconds !== undefined)
    ) {
      notices.push(timeLimitNotice(timeLimitSeconds, delegation));
    }
    if (sendNotice !== undefined) notices.push(sendNotice);
    return { timeLimitSeconds, text: [...notices, input.message].join("\n\n") };
  });

  const finishDelegation = ({
    awaitTask,
    readTask,
    threadLaunch,
  }: {
    threadLaunch: ThreadLaunchService["Service"];
    awaitTask: (
      scope: McpThreadInvocationScope,
      taskId: NodeId,
      key: string,
      timeout: number | undefined,
      restore: RestoreInterruptibility,
    ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
    readTask: (
      scope: McpThreadInvocationScope,
      taskId: NodeId,
      timedOut: boolean,
      acknowledge: boolean,
    ) => Effect.Effect<OrchestratorMcpDelegateTaskResult, OrchestratorMcpFailure>;
  }) =>
    Effect.fn("OrchestratorMcpService.finishDelegation")(function* (
      scope: McpThreadInvocationScope,
      input: OrchestratorMcpDelegateTaskInput,
      key: string,
      commandId: CommandId,
      result: OrchestratorV2DispatchResult,
      restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = (effect) =>
        effect,
    ) {
      const taskEvent = result.storedEvents.find(
        (stored) =>
          stored.event.type === "subagent.updated" && stored.event.payload.origin === "app_owned",
      );
      if (taskEvent?.event.type !== "subagent.updated") {
        return yield* failure(
          "orchestration_error",
          "Delegated task command did not produce a task projection.",
        );
      }
      const { id: taskId, childThreadId } = taskEvent.event.payload;
      if (childThreadId !== null && !result.replayed) {
        const childRunEvent = result.storedEvents.find(
          (stored) =>
            stored.event.type === "run.created" && stored.event.threadId === childThreadId,
        );
        if (
          childRunEvent?.event.type === "run.created" &&
          childRunEvent.event.payload.workspacePreparation !== undefined
        ) {
          yield* threadLaunch.prepareRun({
            commandId,
            threadId: childThreadId,
            runId: childRunEvent.event.payload.id,
          });
        }
      }
      return yield* input.mode === "wait"
        ? awaitTask(scope, taskId, key, input.timeoutMs, restore)
        : restore(readTask(scope, taskId, false, true));
    });

  const finishThreadSend = Effect.fnUntraced(function* (
    scope: McpInvocationScope,
    input: OrchestratorMcpThreadSendInput,
    key: string,
    delegatedTaskTitle: string,
    { thread }: ThreadRecord,
    result: Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementService["Service"]["sendToThread"]>
    >,
  ) {
    let title = thread.title;
    if (
      input.title !== undefined &&
      result.delivery === "started" &&
      result.run.delegatedTaskId !== undefined
    ) {
      const rename = yield* threadManagement
        .dispatch({
          type: "thread.metadata.update",
          commandId: stableCommandId({
            scope,
            requestKey: key,
            operation: "thread-send-title",
          }),
          threadId: input.threadId,
          title: delegatedTaskTitle,
        })
        .pipe(Effect.mapError(threadManagementFailure));
      if (!rename.replayed) title = delegatedTaskTitle;
    }
    const profileNotice = yield* profileDriftNotice(thread);
    return { title, profileNotice };
  });

  const dispatchDelegation = ({
    scope,
    input,
    key,
    delegatedFirstMessage,
    profileLaunch,
    persistent,
    finishDelegation: finish,
    command,
    errorMessage,
  }: {
    scope: McpThreadInvocationScope;
    input: OrchestratorMcpDelegateTaskInput;
    key: string;
    delegatedFirstMessage: string;
    profileLaunch: OrchestrationV2Run["profileLaunch"];
    persistent: ReturnType<typeof persistentReuse>;
    finishDelegation: ReturnType<typeof finishDelegation>;
    command: Omit<
      Extract<Parameters<typeof threadManagement.dispatch>[0], { type: "delegated_task.request" }>,
      "type" | "createdBy" | "creationSource" | "completionWake"
    >;
    errorMessage: (error: unknown) => string;
  }) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const dispatch = threadManagement
          .dispatch(
            {
              ...command,
              type: "delegated_task.request",
              createdBy: "agent",
              creationSource: "mcp",
              completionWake: input.mode === "wait" ? "settled_only" : "always",
            },
            delegatedFirstMessage,
          )
          .pipe(
            Effect.provideService(
              ProfileLaunch,
              profileLaunch && { commandId: command.commandId, launch: profileLaunch },
            ),
            Effect.mapError((error) =>
              error._tag === "ThreadManagementProviderInstanceDisabledError"
                ? threadManagementFailure(error)
                : failure(
                    "orchestration_error",
                    `Unable to create delegated task: ${userFacingDispatchErrorMessage(error) ?? errorMessage(error)}`,
                  ),
            ),
          );
        const result = yield* persistent === undefined
          ? dispatch
          : persistent.dispatchGuarded(dispatch, restore);
        return yield* finish(scope, input, key, command.commandId, result, restore);
      }),
    );

  return {
    resolvePreferences,
    dispatchDelegation,
    prepareThreadSend,
    finishThreadSend,
    finishDelegation,
    readCapabilitySettings,
    listProfileCapabilities,
    delegationRestriction,
    plan,
    persistentReuse,
  };
});
