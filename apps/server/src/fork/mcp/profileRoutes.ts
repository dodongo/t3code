import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";
import {
  OrchestratorMcpFailure,
  type OrchestrationV2Run,
  resolveProjectProviderInstanceEnabled,
  type DelegationSettings,
  ModelSelection,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpTarget,
  type ProjectId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings as Settings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { resolveRuntimeMode } from "../../mcp/delegatedTaskModes.ts";
import {
  advertisedModel,
  CODEX_STACK_PROFILE_INSTANCE,
  resolveDelegationModel,
  resolveDelegationRoute,
} from "../../mcp/delegationProfiles.ts";
import type { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { requireSkillDenyListSupport } from "../../orchestration-v2/RuntimePolicy.ts";
import { evidenceProfile, isEvidenceModel } from "../reviewLoop/hooks.ts";
import type { ForkHooks } from "../ForkHooks.ts";
import { codexStackRoleEnvironment } from "../codexStack.ts";
import { providerConstraints, type makeWorkspaceModels } from "./workspaceModels.ts";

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
      return {
        modelSelection,
        slug: advertisedModel(provider, modelSelection.model)?.slug ?? modelSelection.model,
        supportedRuntimeModes: provider.supportedRuntimeModes,
      };
    }),
  );
});

const sameSelection = Schema.toEquivalence(ModelSelection);
export const profileSettingsKey = ({ delegation }: Settings, name: string) =>
  Hex.encode(
    sha256(
      new TextEncoder().encode(
        JSON.stringify([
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
  main?: {
    readonly currentMain: (
      parent: ThreadRecord,
    ) => Effect.Effect<ModelSelection, OrchestratorMcpFailure>;
    readonly resolveTarget: (input: {
      readonly parent: ThreadRecord;
      readonly providers: ReadonlyArray<ServerProvider>;
      readonly target: OrchestratorMcpTarget;
    }) => Effect.Effect<ResolvedTarget, OrchestratorMcpFailure>;
  },
) {
  return Effect.fn("ProfileDelegation.resolvePreferences")(function* (input: {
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
      if (parent !== undefined && useMain && main !== undefined) {
        attempts.push(
          Effect.gen(function* () {
            const { instanceId, model, options } = yield* input.main ?? main.currentMain(parent);
            if (
              !resolveProjectProviderInstanceEnabled(settings, parent.thread.projectId, instanceId)
            ) {
              return yield* failure(
                "provider_unavailable",
                `Provider instance ${instanceId} is disabled for this project.`,
              );
            }
            return yield* catalog.resolve(instanceId, (providers) =>
              main.resolveTarget({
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
      if (input.after && index <= input.after.preference) continue;
      const resolved = yield* Effect.result(
        Effect.gen(function* () {
          const candidate = yield* attempt;
          const { instanceId, model } = candidate.modelSelection;
          if (
            input.after?.refused.some(({ selection }) =>
              sameSelection(selection, candidate.modelSelection),
            )
          ) {
            return yield* failure(
              "provider_unavailable",
              "This selection already refused the launch.",
            );
          }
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
          if (profileUnavailable !== undefined) {
            const reason = yield* profileUnavailable({
              profile: profileName,
              providerInstanceId: instanceId,
              model,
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
        const source =
          useMain && main !== undefined && parent !== undefined && index === attempts.length - 1
            ? "current Main"
            : `fallback ${index}`;
        return {
          ...resolved.success,
          profileLaunch:
            !pinned &&
            input.inherited === undefined &&
            profile.fallbacks?.length &&
            index <= profile.fallbacks.length
              ? {
                  ...input.after,
                  preference: index,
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
    return yield* failure(first?.code ?? "provider_unavailable", reasons.join(" "));
  });
}
