import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ProviderOptionDescriptor, ProviderOptionSelection } from "@t3tools/contracts/model";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { withLegacyUltracodeEffort } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import { refuseAgentModePick, withoutAgentModePicks } from "../../mcp/delegatedTaskModes.ts";
import { advertisedModel, antigravitySuffixedModel } from "../../mcp/delegationProfiles.ts";
import { providerConstraints } from "./workspaceModels.ts";

export const LISTED_MODEL_LIMIT = 8;
const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

export interface ResolvedTarget {
  readonly modelSelection: ModelSelection;
  readonly slug: string;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
}

function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/**
 * On the generic ACP driver an unlisted model can belong to the catalog another picked option
 * switches to (an agent's provider choice). Returns the listed model whose descriptors offer that
 * switch; the ACP session checks the model against the catalog the agent advertises after applying
 * it. Other drivers hand an unknown slug straight to their CLI, so they keep the up-front refusal.
 */
export const modelCatalogSwitchedByOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) => {
  if (
    provider.driver !== ACP_DRIVER_KIND ||
    options === undefined ||
    advertisedModel(provider, model) !== undefined
  ) {
    return undefined;
  }
  return provider.models.find((candidate) =>
    options.some((selection) => {
      const descriptor = candidate.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === selection.id,
      );
      return (
        descriptor?.type === "select" &&
        descriptor.role === undefined &&
        descriptor.currentValue !== selection.value &&
        descriptor.options.some((choice) => choice.id === selection.value)
      );
    }),
  );
};

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

/** Older persisted selections or providers without descriptors can still hold options a model does not declare. */
export function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

const selectsModel = (selection: ModelSelection, provider: ServerProvider, model: string) =>
  selection.instanceId === provider.instanceId &&
  (advertisedModel(provider, selection.model)?.slug ?? selection.model) ===
    (advertisedModel(provider, model)?.slug ?? model);

/**
 * The options the user saved with their default or fallback model, when a delegated task runs that
 * model. An agent's own mode is left out: a saved one must not widen what the task may do.
 */
export function savedModelOptions(
  settings: Pick<ServerSettings, "defaultModelSelection" | "fallbackModelSelection">,
  provider: ServerProvider,
  model: string,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const saved = [settings.defaultModelSelection, settings.fallbackModelSelection].find(
    (selection) => selection !== null && selectsModel(selection, provider, model),
  );
  const descriptors = advertisedModel(provider, model)?.capabilities?.optionDescriptors;
  return withoutAgentModePicks(
    knownOptions(withLegacyUltracodeEffort(descriptors, saved?.options), descriptors),
    descriptors ?? [],
  );
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> => {
  const descriptors = descriptorModel?.capabilities?.optionDescriptors;
  const normalized = withLegacyUltracodeEffort(descriptors, options);
  if (normalized === undefined) return Effect.undefined;
  const invalid = invalidOptionSelections(normalized, descriptors);
  return invalid.length > 0
    ? Effect.fail(
        failure(
          "invalid_request",
          `Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`,
        ),
      )
    : Effect.succeed(normalized);
};

export const resolveProviderTarget = Effect.fn("resolveProviderTarget")(function* (input: {
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly target: OrchestratorMcpTarget | undefined;
  readonly instanceId: ServerProvider["instanceId"];
  readonly adapters: ReadonlySet<ServerProvider["instanceId"]>;
  readonly instanceDefaultModel?: (
    provider: ServerProvider,
  ) => Effect.Effect<string | undefined, OrchestratorMcpFailure>;
  readonly savedOptions?: (
    provider: ServerProvider,
    model: string,
  ) => Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure>;
  readonly skipAgentModeRefusal?: boolean;
}): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
  const { instanceId } = input;
  const requestedDriver = input.target?.driverKind;
  const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
  if (provider === undefined) {
    return yield* failure(
      "provider_unavailable",
      `Provider instance ${instanceId} is not registered.`,
    );
  }
  if (requestedDriver !== undefined && provider.driver !== requestedDriver) {
    return yield* failure(
      "invalid_request",
      `Provider instance ${instanceId} uses driver ${provider.driver}, not ${requestedDriver}.`,
    );
  }
  const constraints = providerConstraints(provider, input.adapters.has(provider.instanceId));
  if (constraints.length > 0) {
    return yield* failure(
      "provider_unavailable",
      `Provider ${instanceId} cannot run a child task: ${constraints.join(" ")}`,
    );
  }

  const inheritedSelection = input.parent.thread.modelSelection;
  const requestedModel = input.target?.model;
  const antigravityTarget =
    requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
  const model =
    antigravityTarget?.model ??
    requestedModel ??
    (instanceId === inheritedSelection.instanceId
      ? inheritedSelection.model
      : input.instanceDefaultModel === undefined
        ? provider.models[0]?.slug
        : yield* input.instanceDefaultModel(provider));
  if (model === undefined) {
    return yield* failure(
      "model_unavailable",
      `Provider ${instanceId} has no model available for inheritance.`,
    );
  }
  const optionCatalogModel =
    requestedModel === undefined
      ? undefined
      : modelCatalogSwitchedByOptions(provider, model, input.target?.options);
  if (requestedModel !== undefined && optionCatalogModel === undefined) {
    yield* requireAdvertisedModel(provider, model);
  }
  const advertised = advertisedModel(provider, model);
  const descriptors = (advertised ?? optionCatalogModel)?.capabilities?.optionDescriptors;
  const validatedOptions = validateModelOptions(
    provider,
    model,
    input.target?.options,
    optionCatalogModel,
  );
  // A retry only replays its accepted command; options it can no longer validate must not refuse it.
  const requestedOptions = yield* input.skipAgentModeRefusal === true
    ? validatedOptions.pipe(Effect.orElseSucceed(() => undefined))
    : validatedOptions;
  if (input.skipAgentModeRefusal !== true) {
    yield* refuseAgentModePick({
      callerRuntimeMode: input.parent.thread.runtimeMode,
      picked: requestedOptions,
      descriptors: descriptors ?? [],
      held:
        instanceId === input.parent.thread.modelSelection.instanceId
          ? input.parent.thread.modelSelection.options
          : undefined,
    });
  }

  let options = selectsModel(inheritedSelection, provider, model)
    ? knownOptions(withLegacyUltracodeEffort(descriptors, inheritedSelection.options), descriptors)
    : yield* input.savedOptions?.(provider, model) ?? Effect.undefined;
  if (requestedOptions !== undefined || antigravityTarget !== undefined) {
    const selections = new Map(
      (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
        selection.id,
        selection,
      ]),
    );
    if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
      selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
    }
    for (const selection of requestedOptions ?? []) {
      selections.set(selection.id, selection);
    }
    options = [...selections.values()];
  }
  return {
    modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
    slug: advertised?.slug ?? model,
    supportedRuntimeModes: provider.supportedRuntimeModes,
  };
});
