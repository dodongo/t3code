import {
  DelegationSettings,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendInput,
  resolveProjectProviderInstanceEnabled,
  type CommandId,
  type NodeId,
  type OrchestratorMcpDelegateTaskResult,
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
  antigravitySuffixedModel,
  profileProviderInstance,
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
import { reviewTaskHead } from "../reviewLoop/hooks.ts";
import { agentRunHooks, beforeAgentRun } from "../beforeAgentRun.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { timeLimitNotice } from "../DelegatedTaskTimeLimitReactor.ts";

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

type ThreadRecord = Pick<OrchestrationV2ThreadProjection, "thread">;
type Profile = DelegationSettings["profiles"][string];
type RestoreInterruptibility = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

export const makeProfileDelegation = Effect.fnUntraced(function* (dependencies: {
  readonly providerConstraints: (
    provider: ServerProvider | undefined,
    supportsOrchestrationV2: boolean,
  ) => ReadonlyArray<string>;
  readonly resolveInWorkspace: <A>(input: {
    readonly instanceId: ServerProvider["instanceId"] | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly cwd: string | undefined;
    readonly resolve: (
      providers: ReadonlyArray<ServerProvider>,
    ) => Effect.Effect<A, OrchestratorMcpFailure>;
  }) => Effect.Effect<A, OrchestratorMcpFailure>;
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
    resolveInWorkspace,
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
  const profileUnavailable = Option.flatMapNullishOr(
    yield* Effect.serviceOption(ForkHooks),
    (hooks) => hooks.profileUnavailable,
  );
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
    readonly route: Effect.Success<ReturnType<typeof resolveDelegationRoute>>;
    readonly profile: DelegationSettings["profiles"][string];
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly adapters: ReadonlySet<ServerProvider["instanceId"]>;
    readonly settings: Settings;
    readonly projectId: ProjectId | undefined;
    readonly refresh?: { readonly cwd: string | undefined };
  }) {
    const { instanceId, driver, vendor, model } = input.route;
    if (instanceId === null) {
      return yield* failure(
        "provider_unavailable",
        `No provider instance is mapped for ${vendor}.`,
      );
    }
    const usesProfileInstance = input.profile.providerInstanceId !== undefined;
    const resolve = Effect.fnUntraced(function* (providers: ReadonlyArray<ServerProvider>) {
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
      if (
        input.projectId !== undefined &&
        !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, instanceId)
      ) {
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
      return { modelSelection, supportedRuntimeModes: provider.supportedRuntimeModes };
    });
    return yield* input.refresh === undefined
      ? resolve(input.providers)
      : resolveInWorkspace({
          instanceId,
          providers: input.providers,
          cwd: input.refresh.cwd,
          resolve,
        });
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
    readonly scope: McpInvocationScope;
    readonly settings: Settings;
    readonly profileName: string | undefined;
    readonly callerProfileName: string | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly orchestrationCapableInstanceIds: ReadonlySet<ServerProvider["instanceId"]>;
    readonly projectId: ProjectId | undefined;
    readonly runtimeMode: RuntimeMode;
  }) {
    const {
      scope,
      settings,
      profileName,
      callerProfileName,
      providers,
      orchestrationCapableInstanceIds,
      projectId,
      runtimeMode,
    } = context;
    const callerProfile =
      callerProfileName !== undefined ? settings.delegation.profiles[callerProfileName] : undefined;
    const mainProfiles =
      callerProfileName === undefined ? settings.delegation.mainProfiles : undefined;
    const allowedProfiles = callerProfile?.allowedProfiles;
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
                const route = yield* resolveDelegationRoute(
                  settings.delegation.providerByVendor,
                  profile.model,
                  profile.providerInstanceId,
                );
                const constraint = yield* resolveProfile({
                  route,
                  profile,
                  providers,
                  adapters: orchestrationCapableInstanceIds,
                  settings,
                  projectId,
                }).pipe(
                  Effect.tap((target) => resolveRuntimeMode(runtimeMode, undefined, target)),
                  Effect.flatMap(({ modelSelection }) =>
                    requireSkillDenyListSupport(providerAdapters, modelSelection.instanceId, {
                      deniedSkills: profile.deniedSkills,
                      delegationProfile: name,
                    }),
                  ),
                  Effect.match({
                    onFailure: (error) =>
                      error._tag === "SkillDenyListUnsupportedError"
                        ? `Provider driver ${error.driver} cannot enforce a skill deny list.`
                        : error.message,
                    onSuccess: () => null,
                  }),
                );
                return {
                  name,
                  model: profile.model,
                  providerInstanceId: route.instanceId,
                  options: profile.options ?? {},
                  checkout: profile.checkout,
                  deniedSkillCount: profile.deniedSkills.length,
                  canRunChildTask: constraint === null,
                  constraints: constraint === null ? [] : [constraint],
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
    const remoteWithoutProfile = environmentId !== undefined && input.profile === undefined;
    const { settings, problem } = yield* remoteWithoutProfile
      ? readSettingsSnapshot
      : readDelegationSettings;
    const { thread: callerThread } = yield* caller;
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

  const resolveTarget = Effect.fnUntraced(function* (context: {
    readonly profile: Profile;
    readonly modelOverride: string | undefined;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: Settings;
    readonly projectId: ProjectId;
    readonly cwd: string | undefined;
    readonly parentRuntimeMode: RuntimeMode;
    readonly requestedRuntimeMode: OrchestratorMcpDelegateTaskInput["runtimeMode"];
  }) {
    const {
      profile,
      modelOverride,
      providers,
      settings,
      projectId,
      cwd,
      parentRuntimeMode,
      requestedRuntimeMode,
    } = context;
    const target = yield* resolveProfile({
      route: yield* resolveDelegationRoute(
        settings.delegation.providerByVendor,
        modelOverride ?? profile.model,
        profileProviderInstance(profile, modelOverride),
      ),
      profile: profile,
      providers,
      adapters: yield* loadOrchestrationCapableInstanceIds(),
      settings,
      projectId: projectId,
      refresh: { cwd },
    });
    const runtimeMode = yield* resolveRuntimeMode(parentRuntimeMode, requestedRuntimeMode, target);
    return { modelSelection: target.modelSelection, runtimeMode };
  });

  /**
   * Resolves a profiled child's own model, or the main default model when no provider can run the
   * profile's model or the profile is cooling down after provider failures on its instance. Without
   * a fallback, as for a model the caller chose, those cases fail instead.
   */
  const withProfileFallback = Effect.fnUntraced(function* <
    A extends { readonly modelSelection: ModelSelection },
  >(input: {
    readonly profileName: string | undefined;
    readonly own: Effect.Effect<A, OrchestratorMcpFailure>;
    readonly fallback: Effect.Effect<A, OrchestratorMcpFailure> | undefined;
  }) {
    const { profileName } = input;
    if (profileName === undefined) {
      return { ...(yield* input.own), fallbackNotice: undefined };
    }
    const own = yield* Effect.result(input.own);
    if (
      Result.isFailure(own) &&
      (input.fallback === undefined ||
        (own.failure.code !== "provider_unavailable" && own.failure.code !== "model_unavailable"))
    ) {
      return yield* own.failure;
    }
    const reason = Result.isFailure(own)
      ? own.failure.message
      : Option.isNone(profileUnavailable)
        ? undefined
        : yield* profileUnavailable
            .value({
              profile: profileName,
              providerInstanceId: own.success.modelSelection.instanceId,
            })
            .pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
    if (Result.isSuccess(own) && reason === undefined) {
      return { ...own.success, fallbackNotice: undefined };
    }
    if (input.fallback === undefined) {
      return yield* failure(
        "provider_unavailable",
        `Profile ${profileName} is unavailable: ${reason}`,
      );
    }
    const fallback = yield* input.fallback.pipe(
      Effect.mapError((error) =>
        failure(
          Result.isFailure(own) ? own.failure.code : error.code,
          `Profile ${profileName} is unavailable (${reason}), and its fallback to the main default model failed: ${error.message}`,
        ),
      ),
    );
    const { instanceId, model } = fallback.modelSelection;
    return {
      ...fallback,
      fallbackNotice: `PROFILE FALLBACK: ${profileName} is unavailable, so this child runs on the main default model ${model} (${instanceId}). ${reason} Report ${profileName} as unavailable.`,
    };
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
    /** Resolves the main default model for a child working in `cwd`. */
    readonly mainDefault: (
      cwd: string | undefined,
    ) => Effect.Effect<{ readonly modelSelection: ModelSelection }, OrchestratorMcpFailure>;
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
      mainDefault,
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
          const { modelSelection: selection, fallbackNotice } = yield* withProfileFallback({
            profileName: childProfileName,
            own: Effect.gen(function* () {
              return yield* resolveProfile({
                route: yield* resolveDelegationRoute(
                  latest.delegation.providerByVendor,
                  profile.model,
                  profile.providerInstanceId,
                ),
                profile,
                providers: yield* loadProviders,
                adapters: yield* loadOrchestrationCapableInstanceIds(),
                settings: latest,
                projectId: thread.projectId,
                refresh: { cwd },
              });
            }),
            fallback: mainDefault(cwd),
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
    function* (delegationProfile: string | null | undefined, modelSelection: ModelSelection) {
      if (delegationProfile == null) return undefined;
      const { delegation } = yield* serverSettings.getSettings;
      const profile = delegation.profiles[delegationProfile];
      if (profile?.persistent !== true) return;
      const route = yield* resolveDelegationRoute(
        delegation.providerByVendor,
        profile.model,
        profile.providerInstanceId,
      );
      if (route.instanceId === null) return;
      const provider = (yield* loadProviders).find(
        ({ instanceId }) => instanceId === route.instanceId,
      );
      const family = (model: string) =>
        (provider === undefined ? undefined : antigravitySuffixedModel(provider, model))?.model ??
        model;
      if (
        route.instanceId === modelSelection.instanceId &&
        family(route.model) === family(modelSelection.model)
      )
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
    const { delegationProfile: profile } = target.thread;
    const hasReceipt =
      input.clientRequestId === undefined ? undefined : threadManagement.hasReceipt(commandId);
    const delegation =
      profile === undefined || (yield* hasReceipt ?? Effect.succeed(false))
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
    const notices: Array<string> = [];
    if (
      sendNotice === undefined &&
      delegation !== undefined &&
      profile !== undefined &&
      target.thread.lineage.relationshipToParent === "subagent" &&
      target.thread.lineage.parentThreadId === senderThreadId
    ) {
      const minutes = delegation.profiles[profile]?.timeLimitMinutes;
      if (minutes !== undefined) {
        notices.push(
          `Profile default: ${timeLimitNotice(minutes, delegation)} If your parent set a task deadline, follow the limit shown by your task clock instead.`,
        );
      }
    }
    if (sendNotice !== undefined) notices.push(sendNotice);
    return [...notices, input.message].join("\n\n");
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
    const { delegationProfile, modelSelection } = thread;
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
    const profileNotice = yield* profileDriftNotice(delegationProfile, modelSelection);
    return { title, profileNotice };
  });

  const dispatchDelegation = ({
    scope,
    input,
    key,
    delegatedFirstMessage,
    persistent,
    finishDelegation: finish,
    command,
    errorMessage,
  }: {
    scope: McpThreadInvocationScope;
    input: OrchestratorMcpDelegateTaskInput;
    key: string;
    delegatedFirstMessage: string;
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
    withProfileFallback,
    dispatchDelegation,
    prepareThreadSend,
    finishThreadSend,
    finishDelegation,
    readCapabilitySettings,
    listProfileCapabilities,
    plan,
    resolveTarget,
    persistentReuse,
  };
});
