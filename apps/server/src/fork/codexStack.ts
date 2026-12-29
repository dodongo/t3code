import * as NodePath from "@effect/platform-node/NodePath";
import type * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Effect from "effect/Effect";
import type { CodexSettings } from "@t3tools/contracts/settings";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { sha256 } from "@noble/hashes/sha2";
import * as Hex from "effect/encoding/Hex";
import {
  isMainProfilePolicy,
  terraOrchestratorWindow,
  type ProviderAdapterRuntimePolicy,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as Schema from "effect/Schema";
import type { V2HooksListResponse, V2AdditionalContextEntry } from "effect-codex-app-server/schema";
import { AGENT_MCP_SERVER_ENV } from "../preview/PortScanner.ts";

const terra = "gpt-6.1-terra";
const catalogWindows = Schema.fromJsonString(
  Schema.Struct({
    models: Schema.Array(
      Schema.Struct({
        slug: Schema.String,
        t3_main_window: Schema.optionalKey(
          Schema.Struct({
            context_window: Schema.Int.check(Schema.isGreaterThan(0)),
            auto_compact_token_limit: Schema.Int.check(Schema.isGreaterThan(0)),
          }),
        ),
        context_window: Schema.optional(Schema.NullOr(Schema.Int)),
        max_context_window: Schema.optional(Schema.NullOr(Schema.Int)),
        effective_context_window_percent: Schema.optional(Schema.NullOr(Schema.Int)),
        auto_compact_token_limit: Schema.optional(Schema.NullOr(Schema.Int)),
      }),
    ),
  }),
);

interface ThreadInput {
  readonly threadId: ThreadId | null;
  readonly mcpSession: McpProviderSessionConfig | undefined;
  readonly mcpServerNames?: { readonly stackReady?: boolean };
  readonly modelSelection?: { readonly model: string };
  readonly runtimePolicy?: ProviderAdapterRuntimePolicy;
  readonly reasoningEffort?: string | undefined;
  readonly backgroundCompaction: boolean;
  readonly delegatedInstructions?: string | undefined;
  readonly projectPath: string;
}

const isIsolated = Schema.is(
  Schema.Struct({
    cli_auth_credentials_store: Schema.Literal("file"),
    forced_login_method: Schema.Literal("chatgpt"),
    model_provider: Schema.Literal("openai"),
    openai_base_url: Schema.optionalKey(Schema.NullOr(Schema.Literal(""))),
    chatgpt_base_url: Schema.Literal("https://chatgpt.com/backend-api/"),
    model_providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    model_catalog_json: Schema.String,
    model_instructions_file: Schema.String,
    web_search: Schema.Literal("disabled"),
    project_doc_max_bytes: Schema.Literal(0),
    mcp_servers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    features: Schema.Struct({
      hooks: Schema.Literal(true),
      token_budget: Schema.Literal(true),
      shell_tool: Schema.Literal(false),
      unified_exec: Schema.Literal(false),
      apps: Schema.Literal(false),
      plugins: Schema.Literal(false),
      remote_plugin: Schema.Literal(false),
      code_mode: Schema.Literal(false),
      code_mode_only: Schema.Literal(false),
      multi_agent: Schema.Literal(false),
      multi_agent_v2: Schema.Literal(false),
      view_image: Schema.Literal(false),
      image_generation: Schema.Literal(false),
      skip_host_skill_discovery: Schema.Literal(true),
    }),
  }),
);
const stackHooks = [
  {
    eventName: "preCompact",
    command: "~/.agents/core/bin/session-codex-compact",
    matcher: "manual|auto",
    additionalContextLimit: null,
    currentHash: "sha256:b23cd8f803e392218b54399ffe37378b10212b353b2a3dd7b788155364a8e7b9",
    windowsHash: "sha256:aa3aa6d8bd0dd66c16a6f62f3fe720cf652284ad669f3057d7570bb9fc7ea706",
  },
  {
    eventName: "sessionStart",
    command: "~/.agents/core/bin/session-codex-compact",
    matcher: "compact|resume",
    additionalContextLimit: 65_536,
    currentHash: "sha256:a3a18729c528691fadc9b86b2dbb4af920d4e96c10c15dce198ad2ad062aacdb",
    windowsHash: "sha256:153010f753fe16287888123459fa2a6ab0c4556113d71c939d167e75f6bef523",
  },
  {
    eventName: "userPromptSubmit",
    command: "~/.agents/core/bin/turn-guard prompt",
    matcher: null,
    additionalContextLimit: null,
    currentHash: "sha256:10c32ff9236cf34ca02288e8a4c473d7933c687e6d6c046810c0569611f18baf",
    windowsHash: "sha256:7b147158f48bdf9757b4bed7d637008f635eca008c66dcc541c5fe6abb713b67",
  },
  {
    eventName: "stop",
    command: "~/.agents/core/bin/turn-guard stop",
    matcher: null,
    additionalContextLimit: null,
    currentHash: "sha256:b0b77f151c611f26cfb952e484b856125c1bc479266d6e4cd9842235e68d8d06",
    windowsHash: "sha256:4f16b3d5107ebfd11c5f11d48830680fc2ca29b7012a999dd5804ef8d5483abd",
  },
] as const;
const acceptsHooks =
  (windows: boolean) =>
  ({ data }: V2HooksListResponse, cwd: string | null | undefined) => {
    const [entry] = data;
    if (
      data.length !== 1 ||
      !entry ||
      (cwd != null && entry.cwd !== cwd) ||
      entry.errors.length !== 0
    ) {
      return false;
    }
    const enabled = entry.hooks.filter((hook) => hook.enabled);
    return (
      enabled.length === stackHooks.length &&
      stackHooks.every((expected) =>
        enabled.some(
          (hook) =>
            hook.source === "sessionFlags" &&
            hook.trustStatus === "trusted" &&
            hook.handlerType === "command" &&
            !hook.async &&
            hook.eventName === expected.eventName &&
            hook.command ===
              (windows
                ? expected.command
                    .replace(
                      "~/.agents/core/bin/session-codex-compact",
                      "~/.t3/stack/session-codex-compact.exe",
                    )
                    .replace("~/.agents/core/bin/turn-guard", "~/.t3/stack/turn-guard.exe")
                : expected.command) &&
            (hook.matcher ?? null) === expected.matcher &&
            (hook.additionalContextLimit ?? null) === expected.additionalContextLimit &&
            hook.currentHash === (windows ? expected.windowsHash : expected.currentHash),
        ),
      )
    );
  };

interface Binding {
  readonly cwd?: string;
  readonly baseInstructions?: string;
  readonly developerInstructions?: string;
  readonly config: Readonly<Record<string, Schema.Json>>;
}
const sameConfig = Schema.toEquivalence(Schema.Json);
const needsReload = (loaded: Binding | undefined, next: Binding, turnOverridesEffort = false) => {
  if (
    !loaded ||
    loaded.cwd !== next.cwd ||
    loaded.baseInstructions !== next.baseInstructions ||
    loaded.developerInstructions !== next.developerInstructions
  ) {
    return true;
  }
  if (!turnOverridesEffort || typeof next.config.model_reasoning_effort !== "string") {
    return !sameConfig(loaded.config, next.config);
  }
  const { model_reasoning_effort: _loadedEffort, ...loadedConfig } = loaded.config;
  const { model_reasoning_effort: _nextEffort, ...nextConfig } = next.config;
  return !sameConfig(loadedConfig, nextConfig);
};

const decodeRoleSkills = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
export function codexStackRoleEnvironment(
  name: string | undefined,
  environment: ProviderAdapterRuntimePolicy["profileEnvironment"],
  deniedSkills: ProviderAdapterRuntimePolicy["deniedSkills"],
) {
  const role = name === "ft-reviewer" ? "reviewer" : name?.split("-", 1)[0];
  if (
    (role !== "coworker" && role !== "reviewer") ||
    environment === undefined ||
    Object.keys(environment).length !== 3 ||
    environment.PI_SUBAGENT_PROFILE !== role ||
    environment.GIT_REPO_DELEGATE !== "1"
  ) {
    return undefined;
  }
  const roleSkills = decodeRoleSkills(environment.PI_SUBAGENT_DENIED_SKILLS);
  return roleSkills._tag === "Some" &&
    roleSkills.value.every((skill) => deniedSkills?.includes(skill))
    ? environment
    : undefined;
}
const sessionVariable = "CODEX_AGENT_STACK_SESSION_ID";
const codemodeServers = (servers: ReadonlyArray<ResolvedMcpServer>) => {
  const env: Record<string, string> = {};
  const reference = (value: string) => {
    const name = `T3_MCP_SERVER_${Object.keys(env).length}_SECRET`;
    env[name] = value;
    return `\${${name}}`;
  };
  const references = (values: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(values).map(([name, value]) => [name, reference(value)]));
  const mounted = servers.map(({ name, transport }) => [
    name,
    transport.type === "stdio"
      ? {
          type: "stdio",
          command: reference(transport.command),
          args: transport.args.map(reference),
          env: {
            ...references(mcpServerVariableRecord(transport.env)),
            [AGENT_MCP_SERVER_ENV]: "1",
          },
        }
      : {
          type: "http",
          url: reference(transport.url),
          headers: references(mcpServerVariableRecord(transport.headers)),
        },
  ]);
  return {
    env,
    config: JSON.stringify({
      mcpServers: {
        "t3-code": {
          type: "http",
          url: "${T3_MCP_URL}",
          headers: { Authorization: "Bearer ${T3_MCP_BEARER_TOKEN}" },
          timeout: 3900,
        },
        ...Object.fromEntries(mounted),
      },
    }),
  };
};

interface CodexStackOptions {
  readonly instanceId: string;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
}

export const resolveCodexStackProfile = (
  path: Pick<Path.Path, "join" | "dirname" | "isAbsolute" | "sep">,
  { instanceId, settings, environment }: CodexStackOptions,
) => {
  const windows = path.sep === "\\";
  const home = windows ? environment.USERPROFILE : environment.HOME;
  if (
    instanceId !== "codex-stack" ||
    !home ||
    !(windows ? /^[a-z]:\\/iu.test(home) : home.startsWith("/"))
  )
    return undefined;
  const state = windows ? undefined : environment.XDG_STATE_HOME;
  const stackHome = path.join(
    state?.startsWith("/") ? state : path.join(home, ".local/state"),
    "t3-codex",
  );
  if (
    settings.setupMode === "managed" ||
    settings.shadowHomePath.trim() ||
    settings.homePath !== stackHome ||
    !path.isAbsolute(settings.binaryPath)
  ) {
    return undefined;
  }
  return {
    home,
    stateHome: path.dirname(stackHome),
    catalogPath: path.join(stackHome, "catalog.json"),
    instructionsPath: path.join(stackHome, "instructions.md"),
    delegatedInstructionsPath: path.join(stackHome, "delegated-instructions.md"),
  };
};

/**
 * The `CODEX_AGENT_STACK_SESSION_ID` a Codex Stack thread runs with, or undefined when its id
 * cannot name one.
 */
export const codexStackSessionId = (threadId: string): string | undefined =>
  /^(?:mcp|thread):[\w.:%!~*'()-]+$/.test(threadId)
    ? `t3-${Hex.encode(sha256(new TextEncoder().encode(threadId)))}`
    : /^(?!(?:\.{1,2}|slow-commands|t3-[a-f0-9]{64})$)[\w.-]{1,160}$/i.test(threadId)
      ? threadId
      : undefined;

export const codexStackWithPath = Path.Path.pipe(
  Effect.map((path) => (options: CodexStackOptions) => {
    if (options.instanceId !== "codex-stack") return undefined;
    const profile = resolveCodexStackProfile(path, options);
    const acceptsConfig = (value: unknown) =>
      profile !== undefined &&
      isIsolated(value) &&
      value.model_catalog_json === profile.catalogPath &&
      value.model_instructions_file === profile.instructionsPath &&
      Object.keys(value.mcp_servers ?? {}).length === 0 &&
      Object.keys(value.model_providers ?? {}).length === 0;
    const params = (
      input: ThreadInput,
      window?: { readonly overrideRaw?: number; readonly autoCompactThreshold: number },
    ) => {
      const { threadId, runtimePolicy: policy, mcpSession: session } = input;
      const tools = session?.tools;
      const stackSessionId = threadId === null ? undefined : codexStackSessionId(threadId);
      const scopedRole = codexStackRoleEnvironment(
        policy?.delegationProfile,
        policy?.profileEnvironment,
        policy?.deniedSkills,
      );
      const delegatedBase =
        scopedRole === undefined ? undefined : input.delegatedInstructions?.trim();
      const config: Record<string, Schema.Json> = {
        project_root_markers: [],
        projects: { [input.projectPath]: { trust_level: "untrusted" } },
        "features.async_compaction": false,
        "features.concurrent_reasoning_summaries": true,
        "tools.update_plan.enabled": false,
        ...(input.reasoningEffort === undefined
          ? {}
          : { model_reasoning_effort: input.reasoningEffort }),
        ...(threadId === null ? {} : { "shell_environment_policy.set.T3CODE_THREAD_ID": threadId }),
      };
      if (window?.overrideRaw !== undefined) {
        config.model_context_window = window.overrideRaw;
        config.model_auto_compact_token_limit = window.autoCompactThreshold;
      }
      if (
        profile !== undefined &&
        !options.environment.T3CODE_CODEX_LAUNCH_ARGS?.trim() &&
        threadId !== null &&
        stackSessionId !== undefined &&
        session?.threadId === threadId &&
        session.providerInstanceId === options.instanceId &&
        /^Bearer \S+$/i.test(session.authorizationHeader) &&
        policy?.runtimeMode === "full-access" &&
        policy.interactionMode === "default" &&
        ((policy.delegationProfile === undefined && policy.profileEnvironment === undefined) ||
          Boolean(delegatedBase)) &&
        policy.approvalPolicy === undefined &&
        policy.sandboxPolicy === undefined &&
        (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access") &&
        input.mcpServerNames?.stackReady === true &&
        !tools?.disabledAgentMcpServers?.includes("codemode") &&
        input.modelSelection !== undefined
      ) {
        const deniedNames = [
          ...new Set([...(policy.deniedSkills ?? []), ...(tools?.disabledSkills ?? [])]),
        ].sort();
        const servers = codemodeServers(tools?.servers ?? []);
        const token = policy.environment?.GH_TOKEN;
        config["mcp_servers.codemode"] = {
          command: path.join(
            profile.home,
            path.sep === "\\" ? ".t3/stack/codemode-mcp.exe" : ".agents/core/bin/codemode-mcp",
          ),
          args: ["--session-env", sessionVariable, "--mcp-config", servers.config],
          env: {
            ...servers.env,
            ...(token === undefined ? {} : { GH_TOKEN: Redacted.value(token) }),
            ...scopedRole,
            HOME: profile.home,
            XDG_STATE_HOME: profile.stateHome,
            [sessionVariable]: stackSessionId,
            T3CODE_THREAD_ID: threadId,
            T3_CODEMODE_BACKGROUND: "automatic",
            T3_MCP_URL: session.endpoint,
            T3_MCP_BEARER_TOKEN: session.authorizationHeader.slice(7),
            T3_PI_SKILL_POLICY: JSON.stringify({ deniedNames, deniedRoots: [], deniedFiles: [] }),
          },
          required: true,
          tool_timeout_sec: 3900,
          enabled_tools: ["codemode"],
          omit_tools_from: ["deferred", "code_mode"],
          default_tools_approval_mode: "approve",
        };
      }
      return {
        cwd: policy?.cwd ?? input.projectPath,
        ...(input.modelSelection === undefined ? {} : { model: input.modelSelection.model }),
        ...(delegatedBase
          ? {
              baseInstructions: policy?.instructions
                ? `${delegatedBase}\n\n${policy.instructions}`
                : delegatedBase,
            }
          : policy?.delegationProfile === undefined && policy?.instructions !== undefined
            ? { developerInstructions: policy.instructions }
            : {}),
        config,
      };
    };
    return {
      params,
      configCwd: options.settings.homePath,
      turn: (
        cwd: string | null,
        context: Readonly<Record<string, V2AdditionalContextEntry>> | undefined,
      ) => ({
        environments: [] as const,
        additionalContext: {
          ...context,
          ...(cwd === null
            ? {}
            : {
                t3_code_cwd: {
                  kind: "application" as const,
                  value: cwd.replaceAll(/[\r\n<>]/gu, "?"),
                },
              }),
        },
      }),
      readWindow: (read: FileSystem.FileSystem["readFileString"]) =>
        profile === undefined
          ? Effect.undefined
          : read(profile.catalogPath).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(catalogWindows)),
              Effect.map(({ models }) => {
                return (model: string, policy: ProviderAdapterRuntimePolicy | undefined) => {
                  const target = models.find(({ slug }) => slug === model);
                  if (
                    !target?.context_window ||
                    !target.effective_context_window_percent ||
                    !target.auto_compact_token_limit
                  )
                    return undefined;
                  const main = isMainProfilePolicy(policy) ? target.t3_main_window : undefined;
                  if (model !== terra && !target.t3_main_window) return undefined;
                  const extended = model === terra ? terraOrchestratorWindow(policy) : undefined;
                  const overrideRaw =
                    extended === undefined
                      ? main?.context_window
                      : Math.min(
                          Math.ceil(extended / 0.95),
                          target.max_context_window ?? target.context_window,
                        );
                  const raw = overrideRaw ?? target.context_window;
                  return {
                    ...(overrideRaw === undefined ? {} : { overrideRaw }),
                    maxTokens: Math.floor((raw * target.effective_context_window_percent) / 100),
                    autoCompactThreshold: extended
                      ? Math.floor(raw * 0.9)
                      : (main?.auto_compact_token_limit ?? target.auto_compact_token_limit),
                  };
                };
              }),
              Effect.catch((cause) =>
                Effect.logWarning("Could not read Codex Stack window limits", cause).pipe(
                  Effect.as(undefined),
                ),
              ),
            ),
      acceptsConfig,
      acceptsHooks: acceptsHooks(path.sep === "\\"),
      needsReload,
      delegatedInstructionsPath: profile?.delegatedInstructionsPath,
    };
  }),
);

export const makeCodexStack = codexStackWithPath.pipe(Effect.provide(NodePath.layer));
