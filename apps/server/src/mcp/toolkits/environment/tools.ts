import * as Struct from "effect/Struct";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { ProjectId, SecretRef, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import {
  UsageCategoryCost,
  UsageDay,
  UsageProviderKind,
  UsageSourceStatus,
  UsageTokenTotals,
  UsagePricingStatus,
} from "@t3tools/contracts/usage";
import * as UsageService from "../../../usage/UsageService.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import {
  HttpQuotaAccount,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const settingsCategories = {
  Voice: [
    "speechModelId",
    "speechAcceleration",
    "speechModelUnloadTimeout",
    "speechProjectCustomWords",
    "speechPostProcessingModelSelection",
  ],
  Providers: ["autoUpdateProviders", "idleCompaction", "favorites", "providerModelPreferences"],
  Threads: [
    "defaultModelSelection",
    "fallbackModelSelection",
    "textGenerationModelSelection",
    "addProjectBaseDirectory",
    "ghqCloneLayout",
    "responseStreamingMode",
    "sidebarAutoSettleAfterDays",
    "sidebarAutoSettleKeepPullRequests",
    "sidebarAutoSettleOnMerge",
    "autoResumeLimitedThreads",
    "snoozeLimitedThreads",
    "snoozePresets",
    "promptSuggestionsEnabled",
    "threadTitleInstructions",
  ],
  "Source control & issues": [
    "defaultAutoPull",
    "removeAgentCreditsOnMerge",
    "sourceControlWriterModelSelection",
    "reviewGuidesEnabled",
    "reviewGuideModelSelection",
    "reviewGuideInstructions",
    "pullRequestMergeMethod",
    "sourceControlWritingStyle",
  ],
  Environments: ["environmentIcon", "environmentName"],
  Maintenance: [
    "enableProviderUpdateChecks",
    "continueThreadsAfterServerUpdate",
    "keepAwakeWhileAgentsWork",
    "agentFeedback",
    "storageCleanup",
    "backgroundActivity",
  ],
  Labs: [
    "threadGroupsEnabled",
    "workflowsEnabled",
    "workflowSkippedRunsKept",
    "backgroundCompactionEnabled",
    "deleteOldToolCalls",
  ],
} as const;
export const outsideSettings = [
  "defaultThreadEnvMode",
  "fastWorktreeCheckout",
  "newWorktreesStartFromOrigin",
  "worktreeCleanup",
  "worktreesDirectory",
  "worktreeSubmodules",
  "hiddenThreadTags",
  "hideTaggedThreads",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "usageHistoryRetentionDays",
  "usagePriceOverrides",
  "usageModelAliases",
  "disabledSkills",
] as const;
export const settingKeys = [...Object.values(settingsCategories).flat(), ...outsideSettings];
export const preferenceKeys = settingKeys.filter(
  (key) => key !== "backgroundActivity" && key !== "sourceControlWritingStyle",
);
const editablePreferenceKeys = preferenceKeys.filter(
  (key) => key !== "favorites" && key !== "providerModelPreferences",
);
export const modelActions = {
  setModelFavorites: "favorites",
  setModelsHidden: "providerModelPreferences",
  setProviderModelOrder: "providerModelPreferences",
} as const;
const category = Schema.optionalKey(Schema.Literals(Struct.keys(settingsCategories)));
const PreferenceFields = {
  ...Struct.pick(ServerSettings.fields, preferenceKeys),
  lockedPreferences: Schema.Array(Schema.String),
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    McpSignIn.McpSignIn,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const UsagePeriod = { sinceDay: UsageDay, untilDay: UsageDay, timeZone: TrimmedNonEmptyString };
const Spend = { costUsd: Schema.Number, totalTokens: Schema.Number };
const SpendingShare = {
  ...Spend,
  records: Schema.Number,
  provider: UsageProviderKind,
  costShare: Schema.Number,
  tokenShare: Schema.Number,
};
const Savings = {
  cacheSavingsUsd: Schema.Number,
  cacheSavingsStatus: Schema.Literals(["complete", "partial", "unavailable"]),
};
const UsageHistory = Schema.Struct({
  environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
  ...UsagePeriod,
  sinceTime: Schema.optionalKey(Schema.String),
  untilTime: Schema.optionalKey(Schema.String),
  providers: Schema.Array(UsageProviderKind),
  costUsd: Schema.Number,
  t3CostUsd: Schema.Number,
  records: Schema.Number,
  unpricedRecords: Schema.Number,
  uncachedInputTokens: Schema.Number,
  cachedInputTokens: Schema.Number,
  cacheCreationTokens: Schema.Number,
  outputTokens: Schema.Number,
  ...Savings,
  categoryCost: Schema.Struct({ ...UsageCategoryCost.fields, unsplit: Schema.Number }),
  partial: Schema.Boolean,
});
const UsageBreakdown = Schema.Struct({
  readAt: Schema.String,
  pricing: UsagePricingStatus,
  sources: Schema.Array(
    Schema.Struct({
      provider: UsageProviderKind,
      status: UsageSourceStatus,
      malformedRecords: Schema.Number,
      refreshing: Schema.Boolean,
    }),
  ),
  accessRequired: Schema.Array(UsageProviderKind),
  inProgress: Schema.Boolean,
  outsideRetention: Schema.Boolean,
  duplicateSources: Schema.Number,
  sessions: Schema.Number,
  totalTokens: Schema.Number,
  reasoningTokens: Schema.Number,
  costQuality: Schema.Struct({
    providerReportedShare: Schema.Number,
    modelPricedShare: Schema.Number,
    unpricedShare: Schema.Number,
  }),
  speedCost: Schema.Struct({
    standard: Schema.Number,
    fast: Schema.Number,
    ultrafast: Schema.Number,
    premium: Schema.Number,
  }),
  providers: Schema.Array(
    Schema.Struct({ ...SpendingShare, sessions: Schema.Number, t3CostUsd: Schema.Number }),
  ),
  models: Schema.Array(
    Schema.Struct({
      ...SpendingShare,
      model: Schema.String,
      tokens: UsageTokenTotals,
      unpricedRecords: Schema.Number,
      unpricedTokens: Schema.Number,
    }),
  ),
  nextModelOffset: Schema.NullOr(NonNegativeInt),
  periods: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...Spend,
        day: Schema.String,
        hourStart: Schema.optionalKey(Schema.String),
        byProvider: Schema.Array(Schema.Struct({ ...Spend, provider: UsageProviderKind })),
      }),
    ),
  ),
});
const UsageReadTool = Tool.make("t3_usage_read", {
  ...shared,
  dependencies: [
    ...shared.dependencies,
    ProviderRegistry.ProviderRegistry,
    UsageLimitSources.UsageLimitSources,
    UsageService.UsageService,
  ],
  description:
    "Read one environment's cached quotas, pace and resets. Missing limits do not mean unlimited. Add history: '24h' (target local time) or {sinceDay, untilDay, timeZone} (inclusive YYYY-MM-DD, up to 366 days, IANA zone) for Usage page estimates, not invoices. Repeat per linked environment. Shared sources may overlap. Follow breakdown.nextModelOffset with modelOffset. Unpriced records lack costs, reasoning is part of output.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    history: Schema.optionalKey(Schema.Union([Schema.Literal("24h"), Schema.Struct(UsagePeriod)])),
    providers: Schema.optionalKey(Schema.Array(UsageProviderKind)),
    modelOffset: Schema.optionalKey(NonNegativeInt),
  }),
  success: Schema.Struct({
    history: Schema.optionalKey(UsageHistory),
    breakdown: Schema.optionalKey(UsageBreakdown),
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    readAt: Schema.String,
    quotaSources: Schema.Array(
      Schema.Struct({
        label: Schema.String,
        checkedAt: Schema.String,
        accounts: Schema.Array(
          Schema.Struct({ label: Schema.String, windows: HttpQuotaAccount.fields.windows }),
        ),
      }),
    ),
    pools: Schema.Array(
      Schema.Struct({
        driver: Schema.String,
        accounts: Schema.Array(
          Schema.Struct({
            displayName: Schema.NullOr(Schema.String),
            checkedAt: Schema.String,
            instanceId: Schema.NullOr(Schema.String),
            windows: Schema.Array(ServerProviderUsageWindow),
          }),
        ),
        windows: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            kind: Schema.String,
            label: Schema.String,
            remainingPercent: Schema.Number,
            usedPercent: Schema.Number,
            pace: Schema.NullOr(Schema.Literals(["ahead", "on", "under"])),
            paceRemainingPercent: Schema.NullOr(Schema.Number),
            resets: Schema.Array(
              Schema.Struct({ at: Schema.String, restoresPercent: Schema.Number }),
            ),
          }),
        ),
      }),
    ),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read identity and machine load. To pick the least loaded machine, read each linked environment and compare `machine`. Providers and models: `orchestrator_capabilities`.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,

    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const SettingsListTool = Tool.make("t3_settings_list", {
  ...shared,
  description:
    "Discover server settings by desktop Settings page, fields outside visible pages, model write actions and managed locks. Live quotas: t3_usage_read.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    categories: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    outsideSettings: Schema.Array(Schema.String),
    modelActions: Schema.Record(Schema.String, Schema.String),
    lockedPreferences: Schema.Array(Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const SettingsReadTool = Tool.make("t3_settings_read", {
  ...shared,
  description:
    "Read server settings. Filter by page or field names from t3_settings_list. Omit both for all.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    category,
    fields: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    preferences: Schema.Record(Schema.String, Schema.Unknown),
    lockedPreferences: Schema.Array(Schema.String),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const SettingsUpdateTool = Tool.make("t3_settings_update", {
  ...shared,
  description:
    "Update server settings, not device preferences. Optional category restricts changes to one page. Omit unchanged keys. Arrays replace. Requires a live full-access or default caller.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    category,
    ...Struct.pick(ServerSettingsPatch.fields, [
      ...editablePreferenceKeys,
      ...Struct.keys(modelActions),
    ]),
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef, prefix: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ stored: Schema.Literal(true) }),
]);
const mcpServerFields = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    eager: Schema.optionalKey(Schema.Boolean),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(
      Schema.Struct({
        clientId: TrimmedNonEmptyString,
        clientSecret: Schema.optionalKey(value),
      }),
    ),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List the environment's MCP servers, or with `projectId` that project's own. A secret shows as `{ stored }`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an environment MCP server. Live full-access or default caller only. `command` (+ `args`, `env`) or `url` (+ `headers`, `oauth` for a client the user registered, as Google's need). `eager`: start `command` with every session, not on first use (watchers, ports). A secret is `${ENV_VAR}`, `{ secretRef, prefix? }` from `request_secret`, or `{ stored: true }` to keep one. With `projectId`, that project's; `{ enabled }` alone switches the environment's there.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite)),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead)),
  }),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  UsageReadTool,
  EnvironmentReadTool,
  SettingsListTool,
  SettingsReadTool,
  SettingsUpdateTool,
  McpServersReadTool,
  McpServerUpdateTool,
);
