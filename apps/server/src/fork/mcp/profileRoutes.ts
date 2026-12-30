import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as Settings,
  type DelegationSettings,
} from "@t3tools/contracts/settings";

import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import * as Result from "effect/Result";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProviderTarget, type ResolvedTarget } from "./providerTarget.ts";
import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import {
  advertisedModel,
  CODEX_STACK_PROFILE_INSTANCE,
  preferredCodexStack,
  resolveDelegationModel,
  resolveDelegationRoute,
} from "../../mcp/delegationProfiles.ts";
import type { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { requireSkillDenyListSupport } from "../../orchestration-v2/RuntimePolicy.ts";
import {
  bedrockTerra,
  evidenceProfile,
  finalOpus,
  isEvidenceModel,
  terra,
} from "../reviewLoop/hooks.ts";
import type { ForkHooks } from "../ForkHooks.ts";
import { codexStackRoleEnvironment } from "../codexStack.ts";
import { providerConstraints, type makeWorkspaceModels } from "./workspaceModels.ts";

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

type MakeWorkspaceCatalog = ReturnType<typeof makeWorkspaceModels>["workspaceCatalog"];
type ThreadRecord = Pick<OrchestrationV2ThreadProjection, "thread">;
type Profile = DelegationSettings["profiles"][string];
const resolveProfile = Effect.fn("OrchestratorMcpService.resolveProfile")(function* (input: {
  readonly profile: Pick<Profile, "model" | "providerInstanceId" | "options">;
  readonly modelOverride?: string | undefined;
  readonly evidence: boolean;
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
    return yield* failure("provider_unavailable", `No provider instance is mapped for ${vendor}.`);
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
      const advertised = advertisedModel(provider, modelSelection.model);
      if (input.evidence && model === bedrockTerra && advertised?.slug !== model) {
        return yield* failure(
          "model_unavailable",
          `Provider ${instanceId} does not advertise ${model}.`,
        );
      }
      return {
        modelSelection,
        slug: advertised?.slug ?? modelSelection.model,
        supportedRuntimeModes: provider.supportedRuntimeModes,
      };
    }),
  );
});

export const profileSettingsKey = ({ delegation }: Settings, name: string) =>
  Hex.encode(
    sha256(
      new TextEncoder().encode(
        JSON.stringify([
          "profile-routes-v2",
          name,
          delegation.profiles[name],
          delegation.providerByVendor,
          delegation.timeLimit,
        ]),
      ),
    ),
  );

export function makeProfileRoutes(
  providerAdapters: ProviderAdapterRegistryV2["Service"],
  profileUnavailable: ForkHooks["Service"]["profileUnavailable"],
  loadThread: (threadId: ThreadId) => Effect.Effect<ThreadRecord, OrchestratorMcpFailure>,
) {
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
    readonly main?: Effect.Effect<ModelSelection, OrchestratorMcpFailure> | undefined;
    readonly runtimeMode: RuntimeMode;
    readonly requestedRuntimeMode?: OrchestratorMcpDelegateTaskInput["runtimeMode"];
    readonly target?: OrchestratorMcpDelegateTaskInput["target"];
    readonly inherited?: Effect.Effect<ResolvedTarget, OrchestratorMcpFailure>;
    readonly after?: NonNullable<OrchestrationV2Run["profileLaunch"]>;
    readonly requestedSeconds?: number | undefined;
    readonly quotaRetry?: Scope.Scope | "preview";
  }) {
    const { profileName, settings, parent, catalog, adapters } = input;
    const target: OrchestratorMcpDelegateTaskInput["target"] =
      input.target ?? input.after?.override;
    const profile =
      target?.thinking === undefined
        ? input.profile
        : {
            ...input.profile,
            options: { ...input.profile.options, thinking: target.thinking },
          };
    const evidence = profileName === evidenceProfile;
    const context = { settings, catalog, adapters, projectId: parent?.thread.projectId, evidence };
    const pinned =
      target?.model !== undefined ||
      target?.thinking !== undefined ||
      target?.options !== undefined ||
      target?.providerInstanceId !== undefined ||
      target?.driverKind !== undefined;
    const last = profile.fallbacks?.at(-1) ?? profile;
    const endsWithOpus =
      last.model === `anthropic:${finalOpus}` && last.options?.thinking === "high";
    const backups = profile.fallbacks ?? [];
    const terraBackups = endsWithOpus ? backups.slice(0, -1) : backups;
    const evidenceBackups =
      !pinned &&
      input.inherited === undefined &&
      profile.providerInstanceId === CODEX_STACK_PROFILE_INSTANCE &&
      profile.model === `openai:openai-codex/${terra}` &&
      profile.options?.thinking === "high" &&
      terraBackups.length <= 1 &&
      terraBackups.every(
        (backup) =>
          backup.model === `openai:${bedrockTerra}` &&
          (backup.providerInstanceId ?? settings.delegation.providerByVendor.openai) === "pi" &&
          backup.options?.thinking === "high",
      );
    const evidenceRequirement =
      "Functional review requires GPT-6.1 Terra High on Codex Stack, then optional Bedrock Terra High and Opus 5.6 High in that order, then current Main.";
    if (evidence && target?.model !== undefined && target.model !== profile.model) {
      return yield* failure("invalid_request", evidenceRequirement);
    }
    const allowFallbacks = !pinned && (!evidence || evidenceBackups);
    const preferences = [profile, ...(allowFallbacks ? backups : [])];
    const stackRole = codexStackRoleEnvironment(
      profileName,
      profile.environment,
      profile.deniedSkills,
    );
    const preferStack =
      !evidence &&
      stackRole &&
      (input.requestedRuntimeMode === undefined ||
        input.requestedRuntimeMode === "inherit" ||
        input.requestedRuntimeMode === "full-access");
    const modelOverride = pinned && !evidence ? (target?.model ?? profile.model) : undefined;
    const attempts: Array<{
      index: number;
      attempt: Effect.Effect<ResolvedTarget, OrchestratorMcpFailure>;
    }> = [];
    const stackSelections = new Set<string>();
    for (const [index, candidate] of preferences.entries()) {
      if (index === 0 && input.inherited) {
        attempts.push({ index, attempt: input.inherited });
        continue;
      }
      const stack = preferStack ? preferredCodexStack(candidate, modelOverride) : undefined;
      const key = `${stack?.model ?? candidate.model}:${candidate.options?.thinking ?? ""}`;
      if (stack && !stackSelections.has(key)) {
        attempts.push({ index, attempt: resolveProfile({ ...context, profile: stack }) });
      }
      if (stack || candidate.providerInstanceId === CODEX_STACK_PROFILE_INSTANCE) {
        stackSelections.add(key);
      }
      attempts.push({
        index,
        attempt: resolveProfile({ ...context, profile: candidate, modelOverride }),
      });
    }
    if (allowFallbacks && parent !== undefined) {
      attempts.push({
        index: preferences.length,
        attempt: Effect.gen(function* () {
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
            resolveProviderTarget({
              adapters,
              instanceId,
              parent,
              providers,
              target: { providerInstanceId: instanceId, model, options: options ?? [] },
            }),
          );
        }),
      });
    }
    const reasons: string[] = [];
    let first: OrchestratorMcpFailure | undefined;
    for (const [position, { index, attempt }] of attempts.entries()) {
      if (input.after && position <= input.after.preference) continue;
      const mainFallback = index === preferences.length;
      const resolved = yield* Effect.result(
        Effect.gen(function* () {
          const candidate = yield* attempt;
          const { instanceId, model } = candidate.modelSelection;
          if (
            input.after?.refused.some(({ selection }) =>
              modelSelectionsEqual(selection, candidate.modelSelection),
            )
          ) {
            return yield* failure(
              "provider_unavailable",
              "This selection already refused the launch.",
            );
          }
          const { slug } = candidate;
          if (evidence && !mainFallback && !isEvidenceModel(candidate.modelSelection, index)) {
            return yield* failure("model_unavailable", evidenceRequirement);
          }
          if (
            profile.excludedModels?.some(
              (id) =>
                id === model ||
                id === slug ||
                (slug.startsWith("openai-codex/") && id === `openai:${slug}`) ||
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
          if (instanceId === CODEX_STACK_PROFILE_INSTANCE && !stackRole) {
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
          if (profileUnavailable !== undefined) {
            const reason = yield* profileUnavailable({
              preflight: settings.delegationPreflight,
              profile: profileName,
              providerInstanceId: instanceId,
              model,
              provider: input.quotaRetry ? catalog.provider(instanceId) : undefined,
              retryScope: input.quotaRetry === "preview" ? undefined : input.quotaRetry,
            }).pipe(Effect.mapError((error) => failure("orchestration_error", error.message)));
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
        const source = mainFallback ? "current Main" : `fallback ${index}`;
        return {
          ...resolved.success,
          profileLaunch:
            input.inherited === undefined && attempts.length > 1
              ? {
                  ...input.after,
                  preference: position,
                  ...(mainFallback ? { mainFallback: true as const } : {}),
                  ...(modelOverride === undefined
                    ? {}
                    : { override: { model: modelOverride, ...profile.options } }),
                  settingsKey: profileSettingsKey(settings, profileName),
                  refused: input.after?.refused ?? [],
                  ...(input.requestedRuntimeMode !== undefined &&
                  input.requestedRuntimeMode !== "inherit"
                    ? { fixedMode: true as const }
                    : {}),
                  ...(input.requestedSeconds === undefined
                    ? {}
                    : { requestedSeconds: input.requestedSeconds }),
                }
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
    if (evidence && !evidenceBackups && !reasons.includes(evidenceRequirement))
      reasons.push(evidenceRequirement);
    return yield* failure(first?.code ?? "provider_unavailable", reasons.join(" "));
  });
  return { currentMain, resolvePreferences };
}
