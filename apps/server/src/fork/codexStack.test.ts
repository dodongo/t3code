import { describe, expect, it } from "@effect/vitest";
import { CodexSettings, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { ProviderAdapterV2RuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../serverSettings.ts";
import { ForkHooks } from "./ForkHooks.ts";
import { ForkReadModel } from "./ReadModel.ts";
import { layerWithReadModel } from "./live.ts";
import { mockReadModel } from "./testkit/mock-read-model.ts";
import { codexStack } from "./codexStack.ts";

const home = "/home/agent";
const state = `${home}/.local/state`;
const instanceId = ProviderInstanceId.make("codex-stack");
const settings = Schema.decodeSync(CodexSettings)({
  homePath: `${state}/t3-codex`,
  binaryPath: `${home}/.codex/packages/standalone/current/bin/codex`,
  launchArgs: `-c 'model_catalog_json="${state}/t3-codex/catalog.json"' -c 'model_instructions_file="${state}/t3-codex/instructions.md"'`,
});
const options = { instanceId, settings, environment: { HOME: home } };
const threadId = ThreadId.make("0bf43c28-05ff-474e-b104-b5652a85afba");
const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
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
  threadId,
  mcpSession,
  mcpServerNames: { stackReady: true },
  runtimePolicy,
  modelSelection: { model: "gpt-6.3-astra" },
  reasoningEffort: "persistent",
  backgroundCompaction: true,
};
const server = "mcp_servers.codemode";

describe("codexStack", () => {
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
        return build?.(options);
      });
      expect(yield* select).toBeUndefined();
      expect(yield* select.pipe(Effect.provide(ForkHooks.noop))).toBeUndefined();
      const selected = yield* select.pipe(Effect.provide(live));
      expect(selected?.params(input).config[server]).toBeDefined();
    }),
  );
  it("validates the effective project config, including dotted server names", () => {
    const accepts = codexStack(options)?.acceptsConfig;
    const config = {
      model_catalog_json: settings.homePath + "/catalog.json",
      model_instructions_file: settings.homePath + "/instructions.md",
      web_search: "disabled",
      features: {
        shell_tool: false,
        unified_exec: false,
        apps: false,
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
    expect(accepts?.({ ...config, mcp_servers: {} })).toBe(true);
    for (const patch of [
      { mcp_servers: { "dotted.name": {} } },
      { model_catalog_json: "other" },
      { model_instructions_file: "other" },
      { web_search: "live" },
      { features: { ...config.features, shell_tool: true } },
    ])
      expect(accepts?.({ ...config, ...patch })).toBe(false);
  });
  it("reloads only when the loaded thread's tools, policy, effort or prompt change", () => {
    const stack = codexStack(options);
    if (!stack) throw new Error("missing profile");
    const loaded = stack.params(input);
    expect(stack.needsReload(loaded, stack.params(input))).toBe(false);
    for (const patch of [
      { reasoningEffort: "high" },
      { mcpSession: { ...mcpSession, authorizationHeader: "Bearer rotated" } },
      { runtimePolicy: { ...runtimePolicy, instructions: "changed" } },
      { runtimePolicy: { ...runtimePolicy, cwd: "/other" } },
      { runtimePolicy: { ...runtimePolicy, deniedSkills: ["new"] } },
    ])
      expect(stack.needsReload(loaded, stack.params({ ...input, ...patch }))).toBe(true);
  });

  it("leaves standard instances unchanged", () => {
    expect(codexStack({ ...options, instanceId: "codex" })).toBeUndefined();
  });
  it("binds only codemode, with a scoped T3 endpoint and combined skill policy", () => {
    const params = codexStack(options)?.params(input);
    expect(params).toMatchObject({
      cwd: "/project",
      model: "gpt-6.3-astra",
      developerInstructions: "thread instructions",
      allowProviderModelFallback: false,
      config: {
        "features.async_compaction": false,
        "tools.update_plan.enabled": false,
        model_reasoning_effort: "persistent",
        [server]: {
          command: `${home}/.agents/core/bin/codemode-mcp`,
          required: true,
          enabled_tools: ["codemode"],
          omit_tools_from: ["deferred", "code_mode"],
          env: {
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
    expect(Object.keys(params?.config ?? {}).filter((k) => k.startsWith("mcp_servers."))).toEqual([
      server,
    ]);
    expect(params?.config[server]).toMatchObject({
      args: [
        "--session-env",
        "CODEX_AGENT_STACK_SESSION_ID",
        "--mcp-config",
        expect.stringContaining("Bearer ${T3_MCP_BEARER_TOKEN}"),
      ],
    });
  });
  it("withholds unrestricted tools on restricted modes or mismatched sessions", () => {
    const build = codexStack(options)?.params;
    for (const patch of [
      { runtimeMode: "approval-required" as const },
      { interactionMode: "plan" as const },
      { environment: { A: "1" } },
      { delegationProfile: "coworker" },
      { approvalPolicy: "never" },
      { sandboxPolicy: {} },
      { maxRuntimeMode: "auto" as const },
    ])
      expect(
        build?.({ ...input, runtimePolicy: { ...runtimePolicy, ...patch } }).config,
      ).not.toHaveProperty([server]);
    for (const patch of [
      { modelSelection: { model: "other" } },
      { mcpServerNames: { stackReady: false } },
      { threadId: null },
      { mcpSession: undefined },
      { mcpSession: { ...mcpSession, providerInstanceId: ProviderInstanceId.make("other") } },
      { mcpSession: { ...mcpSession, authorizationHeader: "" } },
      { mcpSession: { ...mcpSession, threadId: ThreadId.make("other") } },
      { mcpSession: { ...mcpSession, tools: { ...tools, disabledAgentMcpServers: ["codemode"] } } },
      {
        mcpSession: {
          ...mcpSession,
          tools: {
            ...tools,
            servers: [
              {
                name: "other",
                transport: { type: "http" as const, url: "http://localhost", headers: [] },
              },
            ],
          },
        },
      },
    ])
      expect(build?.({ ...input, ...patch }).config[server]).toBeUndefined();
    for (const id of [".", "..", "a/b", "slow-commands"]) {
      const invalid = ThreadId.make(id);
      expect(
        build?.({ ...input, threadId: invalid, mcpSession: { ...mcpSession, threadId: invalid } })
          .config[server],
      ).toBeUndefined();
    }
  });
  it("withholds codemode from alternate binaries, launch overrides and shared homes", () => {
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
  });
});
