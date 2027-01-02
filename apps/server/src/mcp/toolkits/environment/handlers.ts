import * as Struct from "effect/Struct";
import * as DateTime from "effect/DateTime";
import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import type {
  McpServerConfig,
  McpServerProjectOverride,
  McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId, SecretRef } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import {
  USAGE_CONTRACT_VERSION,
  type UsageSummaryInput,
  type UsageProviderKind,
} from "@t3tools/contracts/usage";
import { makeWindow } from "@t3tools/shared/usageFormat";
import { mergeUsage, usageByComputer } from "@t3tools/shared/usageMerge";
import * as UsageService from "../../../usage/UsageService.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as Clock from "effect/Clock";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
} from "@t3tools/shared/usageLimits";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import {
  EnvironmentToolkit,
  preferenceKeys,
  settingKeys,
  settingsCategories,
  outsideSettings,
  modelActions,
} from "./tools.ts";

function cutInstructions(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function preferences(
  settings: ServerSettings,
  policy?: Settings.ServerSettingsService["Service"]["managedPolicy"],
) {
  const { backgroundActivity, sourceControlWritingStyle } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    ...Struct.pick(settings, preferenceKeys),
    lockedPreferences: settingKeys.filter((key) => isManagedSettingPath(policy, key)),
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(settings: ServerSettings, projectId: ProjectId | undefined) {
  const servers: { readonly [name: string]: McpServerEntry } =
    projectId === undefined
      ? settings.mcpServers
      : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {});
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                ...(mcpServerStartsEagerly(settings, projectId, name) ? { eager: true } : {}),
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValue };
  readonly eager?: boolean;
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValue };
  readonly oauth?: { readonly clientId: string; readonly clientSecret?: McpValue };
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (
    server.url !== undefined &&
    (server.args !== undefined || server.env !== undefined || server.eager !== undefined)
  ) {
    return yield* invalid("`args`, `env` and `eager` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  const entries = Object.entries(
    (server.command === undefined ? server.headers : server.env) ?? {},
  );
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const stored = new Set(
    (!sameTransport ? [] : transport.type === "stdio" ? transport.env : transport.headers).flatMap(
      (variable) => (variable.sensitive && variable.value !== "" ? [variable.name] : []),
    ),
  );
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value && !stored.has(name)) {
      return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const oauthSecret = server.oauth?.clientSecret;
  const storedOAuthSecret =
    transport?.type === "http" &&
    transport.oauth?.clientSecret?.sensitive === true &&
    transport.oauth.clientSecret.value !== "";
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  const oauth =
    server.oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: server.oauth.clientId,
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.command !== undefined || server.url !== undefined) {
    const config = yield* mcpServerConfig(server, existing, projectId);
    return server.eager === undefined ? config : { ...config, eager: server.eager };
  }
  if (
    server.args !== undefined ||
    server.env !== undefined ||
    server.headers !== undefined ||
    server.eager !== undefined
  ) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled ?? true } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_usage_read: McpToolAccess.readsWithCallerCheck(
    (input) =>
      Effect.gen(function* () {
        const { client } = yield* McpInvocationContext.McpInvocationContext;
        if (input.history !== undefined && client !== undefined && !client.linked) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Usage history requires a T3 agent or linked environment.",
          });
        }
      }),
    (input) =>
      Effect.gen(function* () {
        const {
          settings,
          descriptor: { environmentId, label },
        } = yield* access;
        const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
        const usageLimitSources = yield* (yield* UsageLimitSources.UsageLimitSources).current;
        const now = yield* Clock.currentTimeMillis;
        const presentations = new Map([
          [
            environmentId,
            { entry: { target: { label } }, serverConfig: { providers, usageLimitSources } },
          ],
        ]);
        const accounts = collectLimitAccounts(presentations);
        const limits = {
          environmentId,
          readAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
          quotaSources: collectHttpQuotaSources(presentations).map(
            ({ label, checkedAt, quotaAccounts }) => ({
              label,
              checkedAt,
              accounts: (quotaAccounts ?? []).map(({ label, windows }) => ({ label, windows })),
            }),
          ),
          pools: collectLimitPools(accounts, now).map((pool) => ({
            driver: pool.driver,
            accounts: pool.accounts.map(({ displayName, namedBy, limits }) => ({
              displayName,
              checkedAt: limits.checkedAt,
              instanceId: namedBy?.instanceId ?? null,
              windows: limits.windows,
            })),
            windows: displayLimitWindows(pool).map(
              ({
                id,
                kind,
                label,
                remainingPercent,
                usedPercent,
                pace,
                paceRemainingPercent,
                resets,
              }) => ({
                id,
                kind,
                label,
                remainingPercent,
                usedPercent,
                pace,
                paceRemainingPercent,
                resets: resets.map(({ at, restoresPercent }) => ({
                  at: DateTime.formatIso(DateTime.makeUnsafe(at)),
                  restoresPercent,
                })),
              }),
            ),
          })),
        };
        if (input.history === undefined) {
          if (input.providers !== undefined || input.modelOffset !== undefined)
            return yield* invalid("Providers and modelOffset require history.");
          return limits;
        }
        const period: UsageSummaryInput =
          input.history === "24h"
            ? makeWindow(1, DateTime.toDateUtc(DateTime.makeUnsafe(now)), "hour")
            : input.history;
        const { sinceDay, untilDay, timeZone } = period;
        const start = DateTime.make(sinceDay);
        const end = DateTime.make(untilDay);
        if (
          Option.isNone(start) ||
          Option.isNone(end) ||
          DateTime.formatIsoDate(start.value) !== sinceDay ||
          DateTime.formatIsoDate(end.value) !== untilDay ||
          sinceDay > untilDay ||
          DateTime.toEpochMillis(end.value) - DateTime.toEpochMillis(start.value) >=
            366 * 86400000 ||
          Option.isNone(DateTime.zoneMakeNamed(timeZone))
        ) {
          return yield* invalid(
            "Use an inclusive range of 1 to 366 calendar days and an IANA time zone.",
          );
        }
        const { usageHistoryRetentionDays } = yield* settings.getSettings.pipe(
          Effect.mapError(unavailable),
        );
        const startTime = DateTime.makeZonedUnsafe(period.sinceTime ?? sinceDay, {
          timeZone,
          adjustForTimeZone: period.sinceTime === undefined,
        });
        const inProgress =
          period.untilTime === undefined &&
          untilDay >= DateTime.formatIsoDate(DateTime.makeZonedUnsafe(now, { timeZone }));
        const outsideRetention =
          usageHistoryRetentionDays !== "unlimited" &&
          DateTime.toEpochMillis(startTime) < now - usageHistoryRetentionDays * 86400000;
        const summary = yield* (yield* UsageService.UsageService)
          .readSummary({ ...period, awaitRefresh: true, maxStaleMs: 60_000 })
          .pipe(Effect.mapError(unavailable));
        const selected = new Set(input.providers);
        const includes = (provider: UsageProviderKind) => !selected.size || selected.has(provider);
        const sources = summary.sources.filter(({ fingerprint }) => includes(fingerprint.provider));
        const accessRequired = (summary.accessRequests ?? [])
          .map(({ provider }) => provider)
          .filter(includes);
        const environments = [
          {
            environmentId,
            label,
            summary: {
              ...summary,
              sources,
              buckets: summary.buckets.filter(({ provider }) => includes(provider)),
            },
          },
        ];
        const merged = mergeUsage(environments, USAGE_CONTRACT_VERSION);
        if (merged.contractMismatches.length) return yield* unavailable();
        const spend = usageByComputer(environments, USAGE_CONTRACT_VERSION)[0]?.spend;
        const {
          costUsd,
          records,
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          categoryCost,
          sessions,
          totalTokens,
          reasoningTokens,
          speedCost,
        } = merged;
        const { cacheSavingsUsd, cacheSavingsStatus, ...costQuality } = merged.costQuality;
        const offset = input.modelOffset ?? 0;
        const next = offset + 50;
        const periods = period.resolution === "hour" ? merged.hourly : merged.daily;
        return {
          ...limits,
          history: {
            environmentId,
            sinceDay,
            untilDay,
            timeZone,
            ...(period.sinceTime && period.untilTime
              ? { sinceTime: period.sinceTime, untilTime: period.untilTime }
              : {}),
            providers: [...selected],
            costUsd,
            t3CostUsd: Array.from(spend?.values() ?? []).reduce((sum, row) => sum + row.t3Usd, 0),
            records,
            unpricedRecords: merged.models.reduce((sum, row) => sum + row.unpricedRecords, 0),
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            cacheSavingsUsd,
            cacheSavingsStatus,
            categoryCost,
            partial:
              inProgress ||
              outsideRetention ||
              accessRequired.length > 0 ||
              !sources.length ||
              sources.some(
                (s) =>
                  s.status === "failed" ||
                  s.status === "partial" ||
                  s.refreshing ||
                  s.malformedRecords > 0,
              ) ||
              [...selected].some(
                (provider) => !sources.some((s) => s.fingerprint.provider === provider),
              ),
          },
          breakdown: {
            readAt: summary.readAt,
            pricing: summary.pricing.status,
            sources: sources.map(({ fingerprint, status, malformedRecords, refreshing }) => ({
              provider: fingerprint.provider,
              status,
              malformedRecords,
              refreshing: refreshing ?? false,
            })),
            accessRequired,
            inProgress,
            outsideRetention,
            duplicateSources: merged.duplicateSources.length,
            sessions,
            totalTokens,
            reasoningTokens,
            speedCost,
            costQuality,
            providers: merged.providers.map((row) => ({
              ...row,
              t3CostUsd: spend?.get(row.provider)?.t3Usd ?? 0,
            })),
            models: merged.models.slice(offset, next),
            nextModelOffset: next < merged.models.length ? next : null,
            ...(offset === 0
              ? {
                  periods: periods.map(({ byProvider, ...row }) => ({
                    ...row,
                    byProvider: Array.from(byProvider, ([provider, totals]) => ({
                      provider,
                      ...totals,
                    })),
                  })),
                }
              : {}),
          },
        };
      }),
  ),
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor } = yield* access;
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        machine: yield* machine,
      };
    }),
  ),
  t3_settings_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      return {
        categories: settingsCategories,
        outsideSettings,
        modelActions,
        lockedPreferences: settingKeys.filter((key) =>
          isManagedSettingPath(settings.managedPolicy, key),
        ),
      };
    }),
  ),
  t3_settings_read: McpToolAccess.reads(({ category, fields }) =>
    Effect.gen(function* () {
      const allowed = category === undefined ? settingKeys : settingsCategories[category];
      const selected = allowed.filter((key) => fields === undefined || fields.includes(key));
      if (!selected.length || fields?.some((field) => !selected.some((key) => key === field)))
        return yield* invalid("Select supported settings within the requested category.");
      const { settings } = yield* access;
      const view = preferences(
        yield* settings.getSettings.pipe(Effect.mapError(unavailable)),
        settings.managedPolicy,
      );
      return {
        preferences: Struct.pick(view, selected),
        lockedPreferences: view.lockedPreferences.filter((key) =>
          selected.some((field) => key === field),
        ),
      };
    }),
  ),
  t3_settings_update: McpToolAccess.writesEnvironment(({ category, ...patch }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        if (Object.keys(patch).length === 0)
          return yield* invalid("Specify at least one supported preference.");
        if (category !== undefined) {
          const allowed: readonly string[] = settingsCategories[category];
          const actions = new Map<string, string>(Object.entries(modelActions));
          if (Object.keys(patch).some((key) => !allowed.includes(actions.get(key) ?? key)))
            return yield* invalid("Update only settings within the requested category.");
        }
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
          settings.managedPolicy,
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId !== undefined) yield* requireProject(projectId);
      return mcpServersView(current, projectId);
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller } = yield* check;
        const { settings } = yield* access;
        const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
        if (
          server?.eager !== undefined &&
          isManagedSettingPath(settings.managedPolicy, "eagerMcpServers")
        )
          return yield* invalid("A policy sets which servers start with every session.");
        if (projectId !== undefined) {
          yield* requireProject(projectId);
          const entry =
            server === null
              ? null
              : yield* projectServerEntry(
                  server,
                  current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
                  current.mcpServers[name],
                  caller?.projectId,
                );
          const saved = yield* settings
            .updateProjectMcpServer(projectId, name, entry)
            .pipe(Effect.mapError(unavailable));
          return mcpServersView(saved, projectId);
        }
        const config =
          server === null
            ? null
            : yield* mcpServerConfig(server, current.mcpServers[name], caller?.projectId);
        const saved = yield* (yield* McpSignIn.McpSignIn)
          .saveServer({ threadId: scope.thread?.threadId, name, config, eager: server?.eager })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "ProviderMcpSignInError"
                ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail })
                : unavailable(),
            ),
          );
        return mcpServersView(saved, undefined);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
