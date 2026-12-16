import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import type { CodexSettings, ThreadId } from "@t3tools/contracts";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as Schema from "effect/Schema";

interface ThreadInput {
  readonly threadId: ThreadId | null;
  readonly mcpSession: McpProviderSessionConfig | undefined;
  readonly mcpServerNames?: { readonly stackReady?: boolean };
  readonly modelSelection?: { readonly model: string };
  readonly runtimePolicy?: ProviderAdapterRuntimePolicy;
  readonly reasoningEffort?: string | undefined;
  readonly backgroundCompaction: boolean;
  readonly delegatedInstructions?: string | undefined;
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
    mcp_servers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    features: Schema.Struct({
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
  environment: ProviderAdapterRuntimePolicy["environment"],
  deniedSkills: ProviderAdapterRuntimePolicy["deniedSkills"],
) {
  const role = name?.split("-", 1)[0];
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
const servers = JSON.stringify({
  mcpServers: {
    "t3-code": {
      type: "http",
      url: "${T3_MCP_URL}",
      headers: { Authorization: "Bearer ${T3_MCP_BEARER_TOKEN}" },
      timeout: 3900,
    },
  },
});

interface CodexStackOptions {
  readonly instanceId: string;
  readonly settings: CodexSettings;
  readonly environment: NodeJS.ProcessEnv;
}

export const resolveCodexStackProfile = (
  path: Pick<Path.Path, "join" | "dirname">,
  { instanceId, settings, environment }: CodexStackOptions,
) => {
  const home = environment.HOME;
  if (instanceId !== "codex-stack" || !home?.startsWith("/")) return undefined;
  const state = environment.XDG_STATE_HOME;
  const stackHome = path.join(
    state?.startsWith("/") ? state : path.join(home, ".local/state"),
    "t3-codex",
  );
  if (
    settings.setupMode === "managed" ||
    settings.shadowHomePath.trim() ||
    settings.homePath !== stackHome ||
    settings.binaryPath !== path.join(home, ".codex/packages/standalone/current/bin/codex")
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

export const makeCodexStack = Path.Path.pipe(
  Effect.provide(Path.layer),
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
    const params = (input: ThreadInput) => {
      const { threadId, runtimePolicy: policy, mcpSession: session } = input;
      const tools = session?.tools;
      const scopedRole = codexStackRoleEnvironment(
        policy?.delegationProfile,
        policy?.environment,
        policy?.deniedSkills,
      );
      const delegatedBase =
        scopedRole === undefined ? undefined : input.delegatedInstructions?.trim();
      const config: Record<string, Schema.Json> = {
        "features.async_compaction": false,
        "tools.update_plan.enabled": false,
        ...(input.reasoningEffort === undefined
          ? {}
          : { model_reasoning_effort: input.reasoningEffort }),
        ...(threadId === null ? {} : { "shell_environment_policy.set.T3CODE_THREAD_ID": threadId }),
      };
      if (
        profile !== undefined &&
        !options.environment.T3CODE_CODEX_LAUNCH_ARGS?.trim() &&
        threadId !== null &&
        /^(?!(?:\.{1,2}|slow-commands)$)[\w.-]{1,160}$/i.test(threadId) &&
        session?.threadId === threadId &&
        session.providerInstanceId === options.instanceId &&
        /^Bearer \S+$/i.test(session.authorizationHeader) &&
        policy?.runtimeMode === "full-access" &&
        policy.interactionMode === "default" &&
        ((policy.delegationProfile === undefined && policy.environment === undefined) ||
          Boolean(delegatedBase)) &&
        policy.approvalPolicy === undefined &&
        policy.sandboxPolicy === undefined &&
        (policy.maxRuntimeMode === undefined || policy.maxRuntimeMode === "full-access") &&
        input.mcpServerNames?.stackReady === true &&
        !tools?.servers.length &&
        !tools?.disabledAgentMcpServers?.length &&
        input.modelSelection !== undefined
      ) {
        const deniedNames = [
          ...new Set([...(policy.deniedSkills ?? []), ...(tools?.disabledSkills ?? [])]),
        ].sort();
        config["mcp_servers.codemode"] = {
          command: `${profile.home}/.agents/core/bin/codemode-mcp`,
          args: ["--session-env", sessionVariable, "--mcp-config", servers],
          env: {
            ...scopedRole,
            HOME: profile.home,
            XDG_STATE_HOME: profile.stateHome,
            [sessionVariable]: threadId,
            T3CODE_THREAD_ID: threadId,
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
        ...(policy?.cwd == null ? {} : { cwd: policy.cwd }),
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
      acceptsConfig,
      needsReload,
      delegatedInstructionsPath: profile?.delegatedInstructionsPath,
    };
  }),
);
