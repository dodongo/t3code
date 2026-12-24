import {
  DelegationModelReferenceParts,
  type DelegationSettings,
} from "@t3tools/contracts/settings";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SelectProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ANTIGRAVITY_PROFILE_THINKING_OPTION } from "../provider/acp/AntigravityAcpSupport.ts";

const driverByVendor = {
  openai: "pi",
  anthropic: "claudeAgent",
  google: "antigravity",
} as const;

export const CODEX_STACK_PROFILE_INSTANCE = "codex-stack";
const stackReference = /^openai:openai-codex\/([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/;

const parseModelReference = Schema.decodeUnknownOption(DelegationModelReferenceParts);

export const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

export function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

export function preferredCodexStack(
  preference: Pick<
    DelegationSettings["profiles"][string],
    "model" | "providerInstanceId" | "options"
  >,
  override?: string,
) {
  if (override === undefined && preference.providerInstanceId !== undefined) return;
  if (
    preference.providerInstanceId === CODEX_STACK_PROFILE_INSTANCE &&
    !stackReference.test(preference.model)
  )
    return;
  const reference = parseModelReference(override ?? preference.model);
  if (reference._tag === "None" || reference.value[0] !== "openai") return;
  const native = reference.value[2];
  const model: `openai:${string}` = native.includes("/")
    ? `openai:${native}`
    : `openai:openai-codex/${native}`;
  if (!stackReference.test(model)) return;
  return {
    model,
    providerInstanceId: ProviderInstanceId.make(CODEX_STACK_PROFILE_INSTANCE),
    ...(preference.options === undefined ? {} : { options: preference.options }),
  } as const;
}

export function resolveDelegationRoute(
  providerByVendor: DelegationSettings["providerByVendor"],
  model: string,
  providerInstanceId?: ProviderInstanceId,
  override?: string,
): Effect.Effect<
  {
    readonly vendor: keyof typeof driverByVendor;
    readonly model: string;
    readonly driver: (typeof driverByVendor)[keyof typeof driverByVendor] | "codex";
    readonly instanceId: ProviderInstanceId | null;
  },
  OrchestratorMcpFailure
> {
  if (providerInstanceId === CODEX_STACK_PROFILE_INSTANCE) {
    const authored = stackReference.exec(model)?.[1];
    if (authored === undefined) {
      return Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A codex-stack preference must use openai:openai-codex/<native-slug>.",
        }),
      );
    }
    if (override === undefined) {
      return Effect.succeed({
        vendor: "openai" as const,
        model: authored,
        driver: "codex" as const,
        instanceId: providerInstanceId,
      });
    }
  }
  const effectiveModel = override ?? model;
  const reference = parseModelReference(effectiveModel);
  if (reference._tag === "None") {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Model ${effectiveModel} must use openai:<model>, anthropic:<model> or google:<model>.`,
      }),
    );
  }
  const [vendor, , nativeModel] = reference.value;
  const authored = override === undefined ? reference : parseModelReference(model);
  const pinned =
    providerInstanceId !== CODEX_STACK_PROFILE_INSTANCE &&
    authored._tag === "Some" &&
    authored.value[0] === vendor
      ? providerInstanceId
      : undefined;
  return Effect.succeed({
    vendor,
    model: nativeModel,
    driver: driverByVendor[vendor],
    instanceId:
      pinned ??
      (providerByVendor[vendor] === CODEX_STACK_PROFILE_INSTANCE
        ? null
        : (providerByVendor[vendor] ?? null)),
  });
}

export const resolveDelegationModel = Effect.fn("resolveDelegationModel")(function* (input: {
  readonly provider: ServerProvider;
  readonly model: string;
  readonly profile: Pick<DelegationSettings["profiles"][string], "model" | "options">;
}): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
  const { provider, profile } = input;
  const desired = profile.options?.thinking;
  if (provider.models.length === 0 && provider.instanceId !== CODEX_STACK_PROFILE_INSTANCE) {
    const { model } = input;
    const { instanceId } = provider;
    if (desired === undefined) return { instanceId, model };
    const id =
      provider.driver === "antigravity"
        ? ANTIGRAVITY_PROFILE_THINKING_OPTION
        : provider.driver === "pi"
          ? "thinking"
          : "effort";
    return { instanceId, model, options: [{ id, value: desired }] };
  }
  const legacy = antigravitySuffixedModel(provider, input.model);
  let model = legacy?.model ?? input.model;
  let advertised =
    provider.instanceId === CODEX_STACK_PROFILE_INSTANCE
      ? provider.models.find((candidate) => candidate.slug === model)
      : advertisedModel(provider, model);
  if (!advertised && provider.driver === "pi" && !model.includes("/")) {
    model = `openai-codex/${model}`;
    advertised = advertisedModel(provider, model);
  }
  if (advertised === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "model_unavailable",
      message: `Model ${model} is not advertised by provider ${provider.instanceId}. Use orchestrator_capabilities with search to find models.`,
    });
  }
  let thinking = legacy?.thinking;
  if (desired !== undefined) {
    const descriptors = advertised.capabilities?.optionDescriptors;
    const reasoning = descriptors?.find(
      (option): option is SelectProviderOptionDescriptor =>
        option.type === "select" &&
        (provider.driver === "pi"
          ? option.id === "thinking"
          : provider.driver === "claudeAgent"
            ? option.id === "effort"
            : provider.instanceId === CODEX_STACK_PROFILE_INSTANCE
              ? option.id === "reasoningEffort"
              : option.role === "reasoning"),
    );
    const advertisedSuffix = advertised.slug.slice(advertised.slug.lastIndexOf("-") + 1);
    const embeddedLevel =
      legacy?.thinking.value ??
      (provider.driver === "antigravity" &&
      reasoning?.options.some((option) => option.id === advertisedSuffix)
        ? advertisedSuffix
        : undefined);
    if (embeddedLevel !== undefined && embeddedLevel !== desired) {
      return yield* new OrchestratorMcpFailure({
        code: "model_unavailable",
        message: `Model ${input.model} specifies thinking ${embeddedLevel}, which conflicts with profile thinking ${desired}.`,
      });
    }
    if (!reasoning?.options.some((option) => option.id === desired)) {
      return yield* new OrchestratorMcpFailure({
        code: "model_unavailable",
        message: `Model ${model} on ${provider.instanceId} does not advertise thinking ${desired}.`,
      });
    }
    thinking = { id: reasoning.id, value: desired };
  }

  return {
    instanceId: provider.instanceId,
    model,
    ...(thinking === undefined ? {} : { options: [thinking] }),
  };
});
