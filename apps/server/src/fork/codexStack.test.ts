import { describe, expect, it } from "@effect/vitest";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CodexSettings } from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import { ForkHooks } from "./ForkHooks.ts";
import { ForkReadModel } from "./ReadModel.ts";
import { layerWithReadModel } from "./live.ts";
import { mockReadModel } from "./testkit/mock-read-model.ts";
import * as NodePath from "@effect/platform-node/NodePath";
import { codexStackWithPath as createStack } from "./codexStack.ts";
const makeCodexStack = createStack.pipe(Effect.provide(NodePath.layerPosix));

const home = "/home/agent";
const state = `${home}/.local/state`;
const instanceId = ProviderInstanceId.make("codex-stack");
const settings = Schema.decodeSync(CodexSettings)({
  homePath: `${state}/t3-codex`,
  binaryPath: `${home}/.local/bin/codex`,
  launchArgs: `-c 'model_catalog_json="${state}/t3-codex/catalog.json"' -c 'model_instructions_file="${state}/t3-codex/instructions.md"'`,
});
const options = { instanceId, settings, environment: { HOME: home } };
const user = "C:\\Users\\Agent Name";
const homePath = `${user}\\.local\\state\\t3-codex`;
const binaryPath = `${user}\\.t3\\stack\\codex-agent-stack.exe`;
const windows = {
  ...options,
  settings: { ...settings, homePath, binaryPath },
  environment: { USERPROFILE: user, HOME: home, XDG_STATE_HOME: state },
};
const threadId = ThreadId.make("0bf43c28-05ff-474e-b104-b5652a85afba");
const runtimePolicy = ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/project",
  instructions: "thread instructions",
  deniedSkills: ["beta"],
});
const tools = { servers: [], disabledSkills: ["beta", "alpha"], fingerprint: "test" };
const mcpSession = {
  environmentId: EnvironmentId.make("local"),
  threadId,
  providerSessionId: "session",
  providerInstanceId: instanceId,
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer synthetic",
  browserToolsAvailable: false,
  tools,
};
const input = {
  projectPath: "/resolved/project",
  threadId,
  mcpSession,
  mcpServerNames: { stackReady: true },
  runtimePolicy,
  modelSelection: { model: "gpt-5.4" },
  reasoningEffort: "high",
  backgroundCompaction: true,
};
const server = "mcp_servers.codemode";
const decodeBridge = Schema.decodeUnknownSync(
  Schema.Struct({
    args: Schema.Array(Schema.String),
    env: Schema.Record(Schema.String, Schema.String),
  }),
);

describe("codexStack", () => {
  it.effect("isolates the native Windows profile from Unix and network homes", () =>
    Effect.gen(function* () {
      const build = yield* createStack.pipe(Effect.provide(NodePath.layerWin32));
      const stack = build(windows);
      expect(stack?.params(input).config[server]).toMatchObject({
        command: `${user}\\.t3\\stack\\codemode-mcp.exe`,
        env: { HOME: user, XDG_STATE_HOME: `${user}\\.local\\state` },
      });
      const commonHook = {
        handlerType: "command",
        command: 'if defined USERPROFILE "%USERPROFILE%/.t3/stack/session-codex-compact.exe"',
        async: false,
        source: "sessionFlags",
        sourcePath: "C:\\<session-flags>\\config.toml",
        timeoutSec: 600,
        enabled: true,
        isManaged: false,
        trustStatus: "trusted",
      } as const;
      const preCompact = {
        ...commonHook,
        key: "C:\\<session-flags>\\config.toml:pre_compact:0:0",
        eventName: "preCompact",
        matcher: "manual|auto",
        currentHash: "sha256:613d74129d8df1650d2aff3db7df856c73378e28dabcd2d62ff5f76339b7412a",
        displayOrder: 0,
        additionalContextLimit: null,
      } as const;
      const sessionStart = {
        ...commonHook,
        key: "C:\\<session-flags>\\config.toml:session_start:0:0",
        eventName: "sessionStart",
        matcher: "compact|resume",
        currentHash: "sha256:b6a953a8f9131592e09b9f0f327911d497b48020d2ee59530c92025a884a5c4b",
        displayOrder: 1,
        additionalContextLimit: 65_536,
      } as const;
      const userPromptSubmit = {
        ...commonHook,
        key: "C:\\<session-flags>\\config.toml:user_prompt_submit:0:0",
        eventName: "userPromptSubmit",
        command: 'if defined USERPROFILE "%USERPROFILE%/.t3/stack/turn-guard.exe" prompt',
        matcher: null,
        currentHash: "sha256:3b46a11674fec62372a1250a81c71ce2708731ccb5e7556d7e7bd644350fbcb0",
        displayOrder: 2,
        additionalContextLimit: null,
      } as const;
      const stop = {
        ...commonHook,
        key: "C:\\<session-flags>\\config.toml:stop:0:0",
        eventName: "stop",
        command: 'if defined USERPROFILE "%USERPROFILE%/.t3/stack/turn-guard.exe" stop',
        matcher: null,
        currentHash: "sha256:21a3382ec382e3e2d74b88112f19854ddf5a830cb28ef98baf4e93fe9e85f805",
        displayOrder: 3,
        additionalContextLimit: null,
      } as const;
      const accepts = stack!.acceptsHooks;
      const hooks = [preCompact, sessionStart, userPromptSubmit, stop];
      const entry = { cwd: homePath, hooks, warnings: [], errors: [] };
      expect(accepts({ data: [entry] }, homePath)).toBe(true);
      for (const invalid of [
        hooks.slice(1),
        ...[
          { command: "~/.agents/core/bin/turn-guard stop" },
          {
            currentHash: "sha256:b0b77f151c611f26cfb952e484b856125c1bc479266d6e4cd9842235e68d8d06",
          },
          { trustStatus: "untrusted" as const },
        ].map((change) => [preCompact, sessionStart, userPromptSubmit, { ...stop, ...change }]),
      ]) {
        expect(accepts({ data: [{ ...entry, hooks: invalid }] }, homePath)).toBe(false);
      }
      expect(stack?.delegatedInstructionsPath).toBe(`${homePath}\\delegated-instructions.md`);
      expect(build(options)?.params(input).config[server]).toBeUndefined();
      for (const profile of ["\\\\wsl.localhost\\Ubuntu\\home\\agent", "C:relative"]) {
        const invalid = {
          ...windows,
          environment: { USERPROFILE: profile },
          settings: { ...windows.settings, homePath: `${profile}\\.local\\state\\t3-codex` },
        };
        expect(build(invalid)?.params(input).config[server]).toBeUndefined();
      }
    }),
  );

  it.effect("selects Stack only with live fork hooks", () =>
    Effect.gen(function* () {
      const live = layerWithReadModel.pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(ForkReadModel, mockReadModel({ runs: [] })),
            ServerSettings.layerTest(),
          ),
        ),
      );
      const select = Effect.gen(function* () {
        const build = yield* ForkHooks.codexStack;
        const native = yield* Path.Path.pipe(Effect.provide(NodePath.layer));
        return build?.(native.sep === "\\" ? windows : options);
      });
      expect(yield* select).toBeUndefined();
      expect(yield* select.pipe(Effect.provide(ForkHooks.noop))).toBeUndefined();
      const selected = yield* select.pipe(Effect.provide(live));
      expect(selected?.params(input).config[server]).toBeDefined();
    }),
  );
  it.effect(
    "validates the effective project config, including dotted server names",
    Effect.fnUntraced(function* () {
      const codexStack = yield* makeCodexStack;
      const accepts = codexStack(options)?.acceptsConfig;
      const config = {
        cli_auth_credentials_store: "file",
        forced_login_method: "chatgpt",
        model_provider: "openai",
        chatgpt_base_url: "https://chatgpt.com/backend-api/",
        model_catalog_json: settings.homePath + "/catalog.json",
        model_instructions_file: settings.homePath + "/instructions.md",
        web_search: "disabled",
        project_doc_max_bytes: 0,
        features: {
          hooks: true,
          token_budget: true,
          shell_tool: false,
          unified_exec: false,
          apps: false,
          plugins: false,
          remote_plugin: false,
          code_mode: false,
          code_mode_only: false,
          multi_agent: false,
          multi_agent_v2: false,
          view_image: false,
          image_generation: false,
          skip_host_skill_discovery: true,
        },
      };
      expect(accepts?.(config)).toBe(true);
      expect(
        accepts?.({ ...config, mcp_servers: {}, model_providers: {}, openai_base_url: "" }),
      ).toBe(true);
      for (const patch of [
        { cli_auth_credentials_store: "keyring" },
        { forced_login_method: "api" },
        { model_provider: "other" },
        { openai_base_url: "https://unexpected.invalid/v1" },
        { chatgpt_base_url: "https://unexpected.invalid/backend-api/" },
        { model_providers: { openai: { base_url: "https://unexpected.invalid/v1" } } },
        { mcp_servers: { "dotted.name": {} } },
        { model_catalog_json: "other" },
        { model_instructions_file: "other" },
        { web_search: "live" },
        { project_doc_max_bytes: undefined },
        { project_doc_max_bytes: 1 },
        { features: { ...config.features, hooks: undefined } },
        { features: { ...config.features, hooks: false } },
        { features: { ...config.features, token_budget: undefined } },
        { features: { ...config.features, token_budget: false } },
        { features: { ...config.features, shell_tool: true } },
      ])
        expect(accepts?.({ ...config, ...patch })).toBe(false);
    }),
  );
  it.effect("applies catalog main windows only to main sessions at every effort", () =>
    Effect.gen(function* () {
      const stack = (yield* makeCodexStack)(options);
      if (!stack) throw new Error("missing profile");
      const model = "gpt-6.3-astra";
      const catalog = JSON.stringify({
        models: [
          {
            slug: model,
            context_window: 134_737,
            effective_context_window_percent: 95,
            auto_compact_token_limit: 115_713,
            t3_main_window: { context_window: 84_211, auto_compact_token_limit: 67_713 },
          },
        ],
      });
      const window = yield* stack.readWindow(() => Effect.succeed(catalog));
      const main = { ...runtimePolicy, mainProfile: true as const };
      const other = { ...main, delegationProfile: "reviewer" };
      expect(window?.(model, other)).toEqual({ maxTokens: 128_000, autoCompactThreshold: 115_713 });
      expect(window?.("gpt-6.2-astra", main)).toBeUndefined();
      const ordinary = stack.params(input, window?.(model, other));
      expect(ordinary.config).not.toHaveProperty("model_context_window");
      for (const policy of [main, { ...main, mainOrchestrator: true as const }]) {
        const limits = window?.(model, policy);
        expect(limits).toEqual({
          overrideRaw: 84_211,
          maxTokens: 80_000,
          autoCompactThreshold: 67_713,
        });
        for (const reasoningEffort of ["medium", "high", "xhigh", "max", undefined]) {
          const next = stack.params(
            { ...input, modelSelection: { model }, runtimePolicy: policy, reasoningEffort },
            limits,
          );
          expect(next.config.model_context_window).toBe(84_211);
          expect(next.config.model_auto_compact_token_limit).toBe(67_713);
          expect(stack.needsReload(next, ordinary, true)).toBe(true);
        }
      }
    }),
  );
  it.effect("keeps the coordinator Terra window across effort changes within catalog limits", () =>
    Effect.gen(function* () {
      const stack = (yield* makeCodexStack)(options);
      if (!stack) throw new Error("missing profile");
      const model = "gpt-6.1-terra";
      const policy = { ...runtimePolicy, mainOrchestrator: true as const };
      for (const [max, maxTokens, autoCompactThreshold] of [
        [286_316, 272_000, 257_684],
        [200_000, 190_000, 180_000],
        [101_053, 96_000, 90_947],
      ] as const) {
        const catalog = JSON.stringify({
          models: [
            {
              slug: model,
              default_reasoning_level: "low",
              context_window: 101_053,
              max_context_window: max,
              effective_context_window_percent: 95,
              auto_compact_token_limit: 83_713,
            },
          ],
        });
        const window = yield* stack.readWindow(() => Effect.succeed(catalog));
        const coordinatorWindow = window?.(model, policy);
        expect(coordinatorWindow).toEqual({ overrideRaw: max, maxTokens, autoCompactThreshold });
        const coordinator = { ...input, modelSelection: { model }, runtimePolicy: policy };
        const params = stack.params(coordinator, coordinatorWindow);
        for (const reasoningEffort of [
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultra",
          undefined,
        ]) {
          const next = stack.params({ ...coordinator, reasoningEffort }, coordinatorWindow);
          expect(next.config.model_reasoning_effort).toBe(reasoningEffort);
          expect(next.config.model_context_window).toBe(max);
          expect(next.config.model_auto_compact_token_limit).toBe(autoCompactThreshold);
          if (reasoningEffort !== undefined)
            expect(stack.needsReload(params, next, true)).toBe(false);
        }
        expect(window?.(model, runtimePolicy)).toEqual({
          maxTokens: 96_000,
          autoCompactThreshold: 83_713,
        });
        expect(window?.("other", policy)).toBeUndefined();
        for (const ordinaryWindow of [
          window?.(model, undefined),
          window?.(model, runtimePolicy),
          window?.(model, { ...policy, delegationProfile: "reviewer" }),
          window?.("other", policy),
        ]) {
          const ordinary = stack.params(coordinator, ordinaryWindow);
          expect(ordinary.config).not.toHaveProperty("model_context_window");
          expect(ordinary.config).not.toHaveProperty("model_auto_compact_token_limit");
          expect(stack.needsReload(params, ordinary, true)).toBe(true);
          expect(stack.needsReload(ordinary, params, true)).toBe(true);
        }
      }
    }),
  );
  it.effect(
    "reloads only when the loaded thread's tools, policy, effort or prompt change",
    Effect.fnUntraced(function* () {
      const codexStack = yield* makeCodexStack;
      const stack = codexStack(options);
      if (!stack) throw new Error("missing profile");
      const loaded = stack.params(input);
      expect(stack.needsReload(loaded, stack.params(input))).toBe(false);
      const explicit = stack.params({
        ...input,
        modelSelection: { model: "gpt-6-astra" },
        reasoningEffort: "medium",
      });
      expect(stack.needsReload(loaded, explicit, true)).toBe(false);
      expect(stack.needsReload(undefined, explicit, true)).toBe(true);
      const omitted = stack.params({ ...input, reasoningEffort: undefined });
      expect(stack.needsReload(explicit, omitted)).toBe(true);
      expect(stack.needsReload(explicit, omitted, true)).toBe(true);
      for (const patch of [
        { mcpSession: undefined },
        { mcpSession: { ...mcpSession, endpoint: "http://127.0.0.1:1234/other" } },
        { mcpSession: { ...mcpSession, authorizationHeader: "Bearer rotated" } },
        { runtimePolicy: { ...runtimePolicy, instructions: "changed" } },
        { runtimePolicy: { ...runtimePolicy, cwd: "/other" } },
        { runtimePolicy: { ...runtimePolicy, deniedSkills: ["new"] } },
      ])
        expect(
          stack.needsReload(
            loaded,
            stack.params({ ...input, reasoningEffort: "medium", ...patch }),
            true,
          ),
        ).toBe(true);
      for (const patch of [
        { reasoningEffort: "medium" },
        { mcpSession: { ...mcpSession, authorizationHeader: "Bearer rotated" } },
        { runtimePolicy: { ...runtimePolicy, instructions: "changed" } },
        { runtimePolicy: { ...runtimePolicy, cwd: "/other" } },
        { runtimePolicy: { ...runtimePolicy, deniedSkills: ["new"] } },
      ])
        expect(stack.needsReload(loaded, stack.params({ ...input, ...patch }))).toBe(true);
    }),
  );

  it.effect.each([
    [
      "workflow:" + "0".repeat(64),
      "t3-8dc0e73c0b127df3bdd5eb3010a87a071ffb5c868157fd2e5ffb0a234547b35d",
    ],
    [
      "mcp:launch:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "t3-267224e329b9c8cac2f738e7663319b09d3f981f04eec90feef0123367def543",
    ],
    [
      "thread:delegated-task:command%3Amcp%3A0bf43c28-05ff-474e-b104-b5652a85afba%3Adelegate-task%3A02dabe20-9f22-4544-9a61-f282adca226f",
      "t3-b075a183c8300cc693ac934c1331b783e62af0f706e98b10ffbc87d6253f4449",
    ],
    [
      derive.delegatedTaskThread({ commandId: CommandId.make("command:mcp:review~2") }),
      "t3-e6c98baeb74054ae062f65df3324c8eb685085fefb5f6f00a6b1ba9d0fe7d6be",
    ],
    [
      "thread:mcp:ns:!~*'()" + "x".repeat(530) + ":0",
      "t3-77536ccdba32bc87ac214d33be9645c5244be013d806ffb43d601a0dc389d354",
    ],
    [
      "mcp:cc592698-7441-4afc-97c7-a8f280d6f7ab",
      "t3-bd95f0dfec3ab3ecc5227b375425a5652835fd949626e64c2a5a9653b2659eab",
    ],
  ] as const)(
    "keeps the T3 binding and derives a safe session directory for %s",
    ([id, sessionId]) =>
      Effect.gen(function* () {
        const stack = (yield* makeCodexStack)(options);
        const threadId = ThreadId.make(id);
        const params = stack?.params({
          ...input,
          threadId,
          mcpSession: { ...mcpSession, threadId },
        });
        expect(params?.config[server]).toMatchObject({
          env: { T3CODE_THREAD_ID: id, CODEX_AGENT_STACK_SESSION_ID: sessionId },
        });
      }),
  );
  it.effect(
    "leaves standard instances unchanged",
    Effect.fnUntraced(function* () {
      const codexStack = yield* makeCodexStack;
      expect(codexStack({ ...options, instanceId: "codex" })).toBeUndefined();
    }),
  );
  it.effect(
    "binds only codemode, with a scoped T3 endpoint and combined skill policy",
    Effect.fnUntraced(function* () {
      const codexStack = yield* makeCodexStack;
      const params = codexStack(options)?.params(input);
      expect(params).toMatchObject({
        cwd: "/project",
        model: "gpt-5.4",
        developerInstructions: "thread instructions",
        config: {
          project_root_markers: [],
          projects: { "/resolved/project": { trust_level: "untrusted" } },
          "features.async_compaction": false,
          "features.concurrent_reasoning_summaries": false,
          "tools.update_plan.enabled": false,
          model_reasoning_effort: "high",
          [server]: {
            command: `${home}/.agents/core/bin/codemode-mcp`,
            required: true,
            enabled_tools: ["codemode"],
            omit_tools_from: ["deferred", "code_mode"],
            env: {
              T3_CODEMODE_BACKGROUND: "automatic",
              T3_MCP_URL: mcpSession.endpoint,
              T3_MCP_BEARER_TOKEN: "synthetic",
              T3CODE_THREAD_ID: threadId,
              CODEX_AGENT_STACK_SESSION_ID: threadId,
              T3_PI_SKILL_POLICY:
                '{"deniedNames":["alpha","beta"],"deniedRoots":[],"deniedFiles":[]}',
            },
          },
        },
      });
      expect(Object.keys(params?.config ?? {}).filter((k) => k.startsWith("mcp_servers."))).toEqual(
        [server],
      );
      expect(params?.config[server]).toMatchObject({
        args: [
          "--session-env",
          "CODEX_AGENT_STACK_SESSION_ID",
          "--mcp-config",
          expect.stringContaining("Bearer ${T3_MCP_BEARER_TOKEN}"),
        ],
      });
    }),
  );
  it.effect(
    "starts with other agent servers switched off",
    Effect.fnUntraced(function* () {
      const stack = (yield* makeCodexStack)(options);
      const disabled = { ...tools, disabledAgentMcpServers: ["figma"] };
      expect(stack?.params({ ...input, mcpSession: { ...mcpSession, tools: disabled } })).toEqual(
        stack?.params(input),
      );
    }),
  );
  it.effect(
    "mounts T3's MCP servers behind codemode without exposing their values in its arguments",
    Effect.fnUntraced(function* () {
      const stack = (yield* makeCodexStack)(options);
      if (!stack) throw new Error("missing profile");
      const withServers = (token: string) =>
        stack.params({
          ...input,
          mcpSession: {
            ...mcpSession,
            tools: {
              ...tools,
              servers: [
                {
                  name: "docs",
                  transport: {
                    type: "http",
                    url: "https://docs.test/mcp",
                    headers: [
                      { name: "X-Key", value: token, sensitive: true },
                      { name: "X-Missing", value: "", sensitive: true, valueRedacted: true },
                    ],
                  },
                },
                {
                  name: "machine_refresh",
                  transport: {
                    type: "stdio",
                    command: "/usr/bin/python3",
                    args: ["-IB", '/srv/"quoted"/${HOME}.py'],
                    env: [{ name: "PIN", value: "pin-secret", sensitive: true }],
                  },
                },
              ],
            },
          },
        });
      const params = withServers("key-secret");
      expect(Object.keys(params.config).filter((key) => key.startsWith("mcp_servers."))).toEqual([
        server,
      ]);
      const { args, env } = decodeBridge(params.config[server]);
      const argument = args.at(-1) ?? "";
      expect(argument).not.toMatch(/key-secret|pin-secret/);
      const expanded = argument.replaceAll(/\$\{(\w+)\}/g, (_, name: string) =>
        JSON.stringify(env[name]).slice(1, -1),
      );
      expect(JSON.parse(expanded)).toEqual({
        mcpServers: {
          "t3-code": {
            type: "http",
            url: mcpSession.endpoint,
            headers: { Authorization: "Bearer synthetic" },
            timeout: 3900,
          },
          docs: { type: "http", url: "https://docs.test/mcp", headers: { "X-Key": "key-secret" } },
          machine_refresh: {
            type: "stdio",
            command: "/usr/bin/python3",
            args: ["-IB", '/srv/"quoted"/${HOME}.py'],
            env: { PIN: "pin-secret", T3CODE_MCP_SERVER: "1" },
          },
        },
      });
      expect(stack.needsReload(params, withServers("key-secret"), true)).toBe(false);
      expect(stack.needsReload(params, withServers("rotated"), true)).toBe(true);
      expect(stack.needsReload(params, stack.params(input), true)).toBe(true);
    }),
  );
  it.effect(
    "scopes the workspace GitHub token to codemode and reloads on rotation or removal",
    Effect.fnUntraced(function* () {
      const stack = (yield* makeCodexStack)(options);
      if (!stack) throw new Error("missing profile");
      const withToken = (token: string) =>
        stack.params({
          ...input,
          runtimePolicy: {
            ...runtimePolicy,
            environment: {
              GH_TOKEN: Redacted.make(token),
              PI_SUBAGENT_PROFILE: Redacted.make("reviewer"),
              T3_MCP_BEARER_TOKEN: Redacted.make("wrong"),
            },
          },
        });
      const loaded = withToken("first");
      expect(loaded.config[server]).toMatchObject({
        env: { GH_TOKEN: "first", T3_MCP_BEARER_TOKEN: "synthetic" },
      });
      expect(loaded.config[server]).not.toHaveProperty("env.PI_SUBAGENT_PROFILE");
      expect(stack.needsReload(loaded, withToken("first"))).toBe(false);
      expect(stack.needsReload(loaded, withToken("second"), true)).toBe(true);
      const unbound = stack.params(input);
      expect(unbound.config[server]).not.toHaveProperty("env.GH_TOKEN");
      expect(stack.needsReload(loaded, unbound)).toBe(true);
    }),
  );
  it.effect(
    "uses the shared profile policy only inside the delegated thread's codemode process",
    Effect.fnUntraced(function* () {
      const codexStack = yield* makeCodexStack;
      const stack = codexStack(options);
      const environment = {
        PI_SUBAGENT_PROFILE: "reviewer",
        PI_SUBAGENT_DENIED_SKILLS: '["beta"]',
        GIT_REPO_DELEGATE: "1",
      };
      const delegated = {
        ...runtimePolicy,
        delegationProfile: "reviewer-technical-security",
        profileEnvironment: environment,
        environment: { GH_TOKEN: Redacted.make("workspace-token") },
      };
      const delegatedInstructions = "delegated Stack opening";
      const child = stack?.params({ ...input, runtimePolicy: delegated, delegatedInstructions });
      expect(
        stack?.params({
          ...input,
          runtimePolicy: { ...delegated, delegationProfile: "ft-reviewer" },
          delegatedInstructions,
        }),
      ).toEqual(child);
      expect(stack?.delegatedInstructionsPath).toBe(
        settings.homePath + "/delegated-instructions.md",
      );
      expect(child).not.toHaveProperty("developerInstructions");
      expect(child).toMatchObject({
        baseInstructions: `${delegatedInstructions}\n\n${runtimePolicy.instructions}`,
        config: {
          [server]: {
            env: {
              ...environment,
              GH_TOKEN: "workspace-token",
              T3_MCP_BEARER_TOKEN: "synthetic",
              T3_PI_SKILL_POLICY:
                '{"deniedNames":["alpha","beta"],"deniedRoots":[],"deniedFiles":[]}',
            },
          },
        },
      });
      const main = stack?.params(input);
      expect(main).not.toHaveProperty("baseInstructions");
      expect(main?.config[server]).not.toHaveProperty("env.PI_SUBAGENT_PROFILE");
      expect(child && main && stack?.needsReload(main, child)).toBe(true);
      expect(
        child &&
          stack?.needsReload(
            child,
            stack.params({ ...input, runtimePolicy: delegated, delegatedInstructions: "updated" }),
          ),
      ).toBe(true);
      expect(stack?.params({ ...input, runtimePolicy: delegated }).config[server]).toBeUndefined();
      expect(
        stack?.params({
          ...input,
          runtimePolicy: { ...delegated, deniedSkills: ["inherited", "beta"] },
          delegatedInstructions,
        }).config[server],
      ).toBeDefined();
      for (const patch of [
        { profileEnvironment: undefined },
        { profileEnvironment: { ...environment, OTHER: "1" } },
        { profileEnvironment: { ...environment, PI_SUBAGENT_DENIED_SKILLS: '["different"]' } },
        { profileEnvironment: { ...environment, PI_SUBAGENT_DENIED_SKILLS: "not JSON" } },
        { profileEnvironment: { ...environment, PI_SUBAGENT_PROFILE: "coworker" } },
        { profileEnvironment: { ...environment, GIT_REPO_DELEGATE: "0" } },
        { delegationProfile: "other" },
        { delegationProfile: undefined },
      ]) {
        expect(
          stack?.params({
            ...input,
            runtimePolicy: { ...delegated, ...patch },
            delegatedInstructions,
          }).config[server],
        ).toBeUndefined();
      }
    }),
  );
  it.effect(
    "withholds unrestricted tools on restricted modes or mismatched sessions",
    Effect.fnUntraced(function* () {
      const codexStack = yield* makeCodexStack;
      const build = codexStack(options)?.params;
      for (const patch of [
        { runtimeMode: "approval-required" as const },
        { interactionMode: "plan" as const },
        { profileEnvironment: { A: "1" } },
        { delegationProfile: "coworker" },
        { approvalPolicy: "never" },
        { sandboxPolicy: {} },
        { maxRuntimeMode: "auto" as const },
      ])
        expect(
          build?.({ ...input, runtimePolicy: { ...runtimePolicy, ...patch } }).config,
        ).not.toHaveProperty([server]);
      expect(
        build?.({
          projectPath: input.projectPath,
          threadId,
          mcpSession,
          mcpServerNames: input.mcpServerNames,
          runtimePolicy,
          backgroundCompaction: true,
        }).config[server],
      ).toBeUndefined();
      for (const patch of [
        { mcpServerNames: { stackReady: false } },
        { threadId: null },
        { mcpSession: undefined },
        { mcpSession: { ...mcpSession, providerInstanceId: ProviderInstanceId.make("other") } },
        { mcpSession: { ...mcpSession, authorizationHeader: "" } },
        { mcpSession: { ...mcpSession, threadId: ThreadId.make("other") } },
        {
          mcpSession: { ...mcpSession, tools: { ...tools, disabledAgentMcpServers: ["codemode"] } },
        },
      ])
        expect(build?.({ ...input, ...patch }).config[server]).toBeUndefined();
      for (const id of [
        ".",
        "..",
        "a/b",
        "slow-commands",
        "mcp:../bad",
        "workflow:../bad",
        "workflow:" + "a".repeat(63),
        "workflow:" + "g".repeat(64),
        "thread:delegated-task:../bad",
        "t3-267224e329b9c8cac2f738e7663319b09d3f981f04eec90feef0123367def543",
      ]) {
        const invalid = ThreadId.make(id);
        expect(
          build?.({ ...input, threadId: invalid, mcpSession: { ...mcpSession, threadId: invalid } })
            .config[server],
        ).toBeUndefined();
      }
    }),
  );
  it.effect.each([
    ["/custom/state/", "/custom/state"],
    ["/custom/stale/../state", "/custom/state"],
    ["relative", state],
    ["/", "/"],
  ] as const)(
    "uses the profile generator's state directory for %s",
    Effect.fnUntraced(function* ([configured, expected]) {
      const codexStack = yield* makeCodexStack;
      const environment = { HOME: home, XDG_STATE_HOME: configured };
      const homePath = expected === "/" ? "/t3-codex" : `${expected}/t3-codex`;
      const stack = codexStack({ ...options, settings: { ...settings, homePath }, environment });
      expect(stack?.params(input).config[server]).toMatchObject({
        env: { XDG_STATE_HOME: expected },
      });
      expect(
        codexStack({
          ...options,
          settings: { ...settings, homePath: "/other/t3-codex" },
          environment,
        })?.params(input).config[server],
      ).toBeUndefined();
    }),
  );
  it.effect(
    "withholds codemode from alternate binaries, launch overrides and shared homes",
    Effect.fnUntraced(function* () {
      const codexStack = yield* makeCodexStack;
      for (const patch of [
        { homePath: `${home}/.codex` },
        { binaryPath: "codex" },
        { shadowHomePath: "/other" },
        { setupMode: "managed" as const },
      ]) {
        expect(
          codexStack({ ...options, settings: { ...settings, ...patch } })?.params(input).config[
            server
          ],
        ).toBeUndefined();
      }
      expect(
        codexStack({
          ...options,
          environment: { ...options.environment, T3CODE_CODEX_LAUNCH_ARGS: "--oss" },
        })?.params(input).config[server],
      ).toBeUndefined();
    }),
  );
});
