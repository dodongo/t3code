import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { DelegationSettings } from "@t3tools/contracts/settings";
import type { ServerProvider } from "@t3tools/contracts/server";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import {
  ANTIGRAVITY_PROFILE_THINKING_OPTION,
  applyAntigravityAcpModelSelection,
} from "../provider/acp/AntigravityAcpSupport.ts";
import {
  preferredCodexStack,
  resolveDelegationModel,
  resolveDelegationRoute,
} from "./delegationProfiles.ts";

const antigravityId = ProviderInstanceId.make("agy-work");
const gemini = {
  slug: "gemini-test",
  name: "Gemini Test",
  aliases: ["gemini-alias"],
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        type: "select",
        id: "native-thought-level",
        role: "reasoning",
        label: "Thinking",
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
      },
    ],
  },
} as const satisfies ServerProvider["models"][number];

const antigravity = {
  instanceId: antigravityId,
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-24T00:00:00.000Z",
  models: [gemini],
  slashCommands: [],
  skills: [],
} as const satisfies ServerProvider;

const profile = {
  model: "google:gemini-test",
  deniedSkills: [],
  checkout: "shared",
} as const satisfies DelegationSettings["profiles"][string];

describe("resolveDelegationRoute", () => {
  it.effect("uses the profile pin only for its own vendor and rejects malformed overrides", () =>
    Effect.gen(function* () {
      const claude = ProviderInstanceId.make("claude-work");
      const routes = { anthropic: claude };
      for (const override of [undefined, "google:gemini-alias"]) {
        const route = yield* resolveDelegationRoute(routes, profile.model, antigravityId, override);
        assert.equal(route.instanceId, antigravityId);
        assert.equal(route.model, override === undefined ? "gemini-test" : "gemini-alias");
      }
      const crossVendor = yield* resolveDelegationRoute(
        routes,
        profile.model,
        antigravityId,
        "anthropic:claude-test",
      );
      assert.equal(crossVendor.instanceId, claude);
      const malformed = yield* Effect.flip(
        resolveDelegationRoute(routes, profile.model, antigravityId, "not-a-reference"),
      );
      assert.equal(malformed.code, "invalid_request");
    }),
  );

  it.effect("keeps explicit stack defaults and releases the pin on an override", () =>
    Effect.gen(function* () {
      const stack = ProviderInstanceId.make("codex-stack");
      const pi = ProviderInstanceId.make("pi");
      const routes = { openai: pi };
      const model = "openai:openai-codex/gpt-5.4";
      assert.deepEqual(yield* resolveDelegationRoute(routes, model, stack), {
        vendor: "openai",
        driver: "codex",
        instanceId: stack,
        model: "gpt-5.4",
      });
      for (const choice of ["openai-codex/gpt-5.5", "amazon-bedrock/gpt-5.4"]) {
        assert.deepEqual(yield* resolveDelegationRoute(routes, model, stack, `openai:${choice}`), {
          vendor: "openai",
          driver: "pi",
          instanceId: pi,
          model: choice,
        });
      }
      for (const invalid of ["openai:openai-codex/", "openai:amazon-bedrock/gpt-5.4"]) {
        for (const override of [undefined, model]) {
          assert.equal(
            (yield* Effect.flip(resolveDelegationRoute(routes, invalid, stack, override))).code,
            "invalid_request",
          );
        }
      }
    }),
  );

  it("prefers only native OpenAI model references, preserving their effort", () => {
    const options = { thinking: "medium" };
    const model = "openai:openai-codex/gpt-5.5";
    const preference = { model, options } as const;
    const stack = { ...preference, providerInstanceId: ProviderInstanceId.make("codex-stack") };
    assert.deepEqual(preferredCodexStack(preference), stack);
    for (const providerInstanceId of [stack.providerInstanceId, ProviderInstanceId.make("pi")]) {
      const authored = { ...preference, providerInstanceId };
      assert.isUndefined(preferredCodexStack(authored));
      for (const override of [model, "openai:gpt-5.5"]) {
        assert.deepEqual(preferredCodexStack(authored, override), stack);
      }
      for (const excluded of [
        "google:gemini",
        "anthropic:opus",
        "openai:amazon-bedrock/gpt-5.5",
        "openai:openai-codex/",
        "gpt-5.5",
      ]) {
        assert.isUndefined(preferredCodexStack(authored, excluded));
      }
    }
  });

  it.effect(
    "does not opt into Stack through the vendor route or accept an empty Stack catalog",
    () =>
      Effect.gen(function* () {
        const stack = ProviderInstanceId.make("codex-stack");
        const model = "openai:openai-codex/gpt-5.4";
        const implicit = yield* resolveDelegationRoute({ openai: stack }, model);
        assert.deepEqual(implicit, {
          vendor: "openai",
          driver: "pi",
          instanceId: null,
          model: "openai-codex/gpt-5.4",
        });
        const provider = {
          ...antigravity,
          instanceId: stack,
          driver: ProviderDriverKind.make("codex"),
          models: [],
        };
        const unavailable = yield* Effect.flip(
          resolveDelegationModel({ provider, model: "gpt-5.4", profile: { model } }),
        );
        assert.equal(unavailable.code, "model_unavailable");
        const terra = "gpt-6.1-terra";
        const native = {
          ...gemini,
          slug: terra,
          capabilities: {
            optionDescriptors: [
              {
                type: "select",
                id: "reasoningEffort",
                label: "Reasoning",
                options: [{ id: "max", label: "Max" }],
              },
            ],
          },
        } as const;
        assert.deepEqual(
          yield* resolveDelegationModel({
            provider: { ...provider, models: [native] },
            model: terra,
            profile: { model: `openai:openai-codex/${terra}`, options: { thinking: "max" } },
          }),
          { instanceId: stack, model: terra, options: [{ id: "reasoningEffort", value: "max" }] },
        );
      }),
  );

  it.effect("uses the vendor before the first colon and the configured instance", () =>
    Effect.gen(function* () {
      const pi = ProviderInstanceId.make("pi-bedrock");
      const routes = { openai: pi };
      const route = yield* resolveDelegationRoute(routes, "openai:amazon-bedrock/openai-model:go");
      assert.deepEqual(route, {
        vendor: "openai",
        model: "amazon-bedrock/openai-model:go",
        driver: "pi",
        instanceId: pi,
      });
      const unmapped = yield* resolveDelegationRoute(routes, "anthropic:claude-alias");
      assert.equal(unmapped.driver, "claudeAgent");
      assert.isNull(unmapped.instanceId);
      const unknown = yield* resolveDelegationRoute(routes, "bedrock:openai-model").pipe(
        Effect.flip,
      );
      assert.equal(unknown.code, "invalid_request");
      assert.equal(
        unknown.message,
        "Model bedrock:openai-model must use openai:<model>, anthropic:<model> or google:<model>.",
      );
    }),
  );
});

describe("resolveDelegationModel", () => {
  it.effect.each([
    { model: "gemini-4-neon", switchModel: true },
    { model: "gemini-4-neon-high", switchModel: true },
    { model: "gemini-4-neon-medium", conflict: true },
    { model: "antigravity-default", switchModel: false },
  ])(
    "resolves cold Antigravity selection $model against the live session",
    ({ model, switchModel, conflict }) =>
      Effect.gen(function* () {
        const selected = yield* resolveDelegationModel({
          provider: { ...antigravity, models: [] },
          model,
          profile: { ...profile, options: { thinking: "high" } },
        });
        assert.deepEqual(selected, {
          instanceId: antigravityId,
          model,
          options: [{ id: "t3:antigravity-profile-thinking", value: "high" }],
        });

        const requests: unknown[] = [];
        let currentModel = "gemini-default";
        const getConfigOptions = Effect.sync(
          () =>
            [
              {
                id: "model",
                name: "Model",
                type: "select",
                currentValue: currentModel,
                options: [
                  { value: "gemini-default", name: "Gemini default" },
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                ],
              },
              {
                id: currentModel === "gemini-default" ? "default_thinking" : "native_neon_thinking",
                name: "Thinking",
                type: "select",
                category: "thought_level",
                currentValue: "medium",
                options: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ] as const,
        );
        const apply = applyAntigravityAcpModelSelection({
          runtime: {
            getConfigOptions,
            setConfigOption: (id, value, options) =>
              Effect.gen(function* () {
                if (id === "model" && typeof value === "string") currentModel = value;
                requests.push({ id, value, ...options });
                return { configOptions: yield* getConfigOptions };
              }),
          },
          model: selected.model,
          profileThinking: getModelSelectionStringOptionValue(
            selected,
            ANTIGRAVITY_PROFILE_THINKING_OPTION,
          ),
          mapError: (cause) => cause,
        });
        if (conflict) {
          const error = yield* apply.pipe(Effect.flip);
          assert.propertyVal(
            error,
            "errorMessage",
            "Model gemini-4-neon-medium specifies thinking medium, which conflicts with profile thinking high.",
          );
          assert.deepEqual(requests, []);
        } else {
          assert.equal(yield* apply, switchModel ? "gemini-4-neon" : "gemini-default");
          assert.deepEqual(
            requests,
            switchModel
              ? [
                  { id: "model", value: "gemini-4-neon", resendCurrentValue: true },
                  { id: "native_neon_thinking", value: "high" },
                ]
              : [
                  { id: "model", value: "gemini-default", resendCurrentValue: true },
                  { id: "default_thinking", value: "high" },
                ],
          );
        }
      }),
  );

  it.effect.each([
    { driver: "pi", model: "openai/test", option: "thinking" },
    { driver: "claudeAgent", model: "claude-test", option: "effort" },
    { driver: "antigravity", model: "gemini-4-neon-high", option: undefined },
  ] as const)(
    "keeps the cold $driver selection without adding unspecified thinking",
    ({ driver, model, option }) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`${driver}-work`);
        const provider = {
          ...antigravity,
          instanceId,
          driver: ProviderDriverKind.make(driver),
          models: [],
        };
        assert.deepEqual(yield* resolveDelegationModel({ provider, model, profile }), {
          instanceId,
          model,
        });
        if (option !== undefined) {
          assert.deepEqual(
            yield* resolveDelegationModel({
              provider,
              model,
              profile: { ...profile, options: { thinking: "high" } },
            }),
            {
              instanceId,
              model,
              options: [{ id: option, value: "high" }],
            },
          );
        }
      }),
  );

  it.effect("rejects an unknown model in a populated catalog", () =>
    Effect.gen(function* () {
      const error = yield* resolveDelegationModel({
        provider: antigravity,
        model: "gemini-unknown",
        profile,
      }).pipe(Effect.flip);
      assert.equal(error.code, "model_unavailable");
      assert.equal(
        error.message,
        "Model gemini-unknown is not advertised by provider agy-work. Use orchestrator_capabilities with search to find models.",
      );
    }),
  );

  it.effect.each([
    { title: "advertised alias", model: "gemini-alias", expectedModel: "gemini-alias" },
    {
      title: "legacy reference in a modern catalog",
      model: "gemini-test-high",
      expectedModel: "gemini-test",
    },
  ])("selects the live reasoning option ID for $title", ({ model, expectedModel }) =>
    Effect.gen(function* () {
      const selected = yield* resolveDelegationModel({
        provider: antigravity,
        model,
        profile: { ...profile, options: { thinking: "high" } },
      });
      assert.deepEqual(selected, {
        instanceId: antigravityId,
        model: expectedModel,
        options: [{ id: "native-thought-level", value: "high" }],
      });
    }),
  );

  it.effect("keeps a directly advertised legacy model with no separate thinking option", () =>
    Effect.gen(function* () {
      const model = "gemini-test-high";
      const provider = {
        ...antigravity,
        models: [{ slug: model, name: "Gemini High", isCustom: false, capabilities: null }],
      };
      assert.deepEqual(yield* resolveDelegationModel({ provider, model, profile }), {
        instanceId: antigravityId,
        model,
      });
      const unconfirmed = yield* resolveDelegationModel({
        provider,
        model,
        profile: { ...profile, options: { thinking: "high" } },
      }).pipe(Effect.flip);
      assert.equal(unconfirmed.code, "model_unavailable");
      assert.include(unconfirmed.message, "does not advertise thinking high");
    }),
  );

  it.effect.each([
    { model: "gemini-test-high", thinking: "medium", reason: "conflicts" },
    { model: "gemini-test", thinking: "xhigh", reason: "does not advertise thinking xhigh" },
  ])("refuses unsupported thinking $thinking for $model", ({ model, thinking, reason }) =>
    Effect.gen(function* () {
      const error = yield* resolveDelegationModel({
        provider: antigravity,
        model,
        profile: { ...profile, options: { thinking } },
      }).pipe(Effect.flip);
      assert.equal(error.code, "model_unavailable");
      assert.include(error.message, reason);
    }),
  );
});
