import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummaryInput,
  UsageReadError,
} from "@t3tools/contracts/usage";
import type { UsageService } from "../../../usage/UsageService.ts";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  SecretRef,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import { layerUsageSources } from "../../../../testkit/usageSources.ts";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as DateTime from "effect/DateTime";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../../resourceTelemetry/NativeTelemetryClient.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");
const runId = RunId.make("run:preferences");

it.effect("t3_usage_read returns pooled quotas without credential identifiers", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = (yield* toolkit
      .handle("t3_usage_read", {})
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(result).not.toHaveProperty("history");
    expect(result).toMatchObject({
      environmentId,
      quotaSources: [
        { label: "HTTP", accounts: [{ label: "team", windows: [{ usedPercent: 20 }] }] },
      ],
      pools: [
        {
          driver: "codex",
          windows: [
            {
              remainingPercent: 85,
              pace: "ahead",
              resets: [{ at: "1970-01-08T00:00:00.000Z", restoresPercent: 15 }],
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("private");
  }).pipe(Effect.provide(layerEnvironment())),
);
const history = {
  sinceDay: UsageDay.make("2026-12-01"),
  untilDay: UsageDay.make("2026-12-07"),
  timeZone: "America/New_York",
};
const client = { sessionId: "test", label: "test", access: "read-only" as const };
it.effect(
  "t3_usage_read uses Usage totals and only discloses aggregate history to agents and links",
  () =>
    Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const ongoing = (yield* toolkit
        .handle("t3_usage_read", { history, providers: ["codex"] })
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      expect(ongoing).toMatchObject({
        history: { partial: true },
        breakdown: { inProgress: true },
      });
      yield* TestClock.setTime(Date.UTC(2026, 11, 8, 5));
      const result = (yield* toolkit
        .handle("t3_usage_read", { history, providers: ["codex"] })
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      expect(result).toMatchObject({
        history: {
          ...history,
          environmentId,
          providers: ["codex"],
          costUsd: 6,
          t3CostUsd: 4,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          uncachedInputTokens: 10,
          outputTokens: 3,
          records: 2,
          unpricedRecords: 0,
          partial: false,
          cacheSavingsUsd: 8,
          cacheSavingsStatus: "complete",
          categoryCost: { input: 2, cacheRead: 1, cacheWrite: 2, output: 1, unsplit: 0 },
        },
        breakdown: {
          inProgress: false,
          sessions: 1,
          totalTokens: 38,
          reasoningTokens: 1,
          providers: [{ provider: "codex", t3CostUsd: 4 }],
          models: [{ model: "model", tokens: { cachedInputTokens: 20 } }],
          periods: [
            {
              day: history.sinceDay,
              byProvider: [{ provider: "codex", costUsd: 6, totalTokens: 38 }],
            },
          ],
          nextModelOffset: null,
        },
      });
      expect(JSON.stringify(result)).not.toContain("private");
      const again = (yield* toolkit
        .handle("t3_usage_read", { history, providers: ["codex", "claude"], modelOffset: 50 })
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      expect(again).toMatchObject({ history: { partial: false }, breakdown: { models: [] } });
      expect(again).not.toHaveProperty("breakdown.periods");
      const first = (yield* toolkit
        .handle("t3_usage_read", { history })
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      if (!first || !("breakdown" in first) || first.breakdown?.nextModelOffset !== 50)
        throw new Error("Expected a second page after 50 models");
      expect(first.breakdown.models).toHaveLength(50);
      const last = (yield* toolkit
        .handle("t3_usage_read", { history, modelOffset: first.breakdown.nextModelOffset })
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      expect(last).toMatchObject({
        history: first.history,
        breakdown: { nextModelOffset: null, models: [{ model: "pi-50" }] },
      });
      expect(first.breakdown.models.map((row) => row.model)).not.toContain("pi-50");
      expect(last).not.toHaveProperty("breakdown.periods");
      const older = (yield* toolkit
        .handle("t3_usage_read", {
          history: { ...history, sinceDay: UsageDay.make("2026-08-01") },
          providers: ["codex"],
        })
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      expect(older).toMatchObject({
        history: { partial: true },
        breakdown: { outsideRetention: true },
      });
    }).pipe(
      Effect.provide(
        layerEnvironment({
          client: { ...client, linked: true },
          readSummary: (input) => {
            expect(input).toEqual({
              ...history,
              sinceDay: input.sinceDay,
              awaitRefresh: true,
              maxStaleMs: 60_000,
            });
            return Effect.succeed({
              ...input,
              contractVersion: USAGE_CONTRACT_VERSION,
              readAt: "2026-12-08T00:00:00Z",
              scanDurationMs: 1,
              pricing: { status: "fresh", source: "private", fetchedAt: null, knownModels: 1 },
              sources: (["codex", "pi", "claude"] as const).map((provider) => ({
                fingerprint: {
                  hostId: "private",
                  volumeId: "private",
                  resolvedHomePath: "private",
                  provider,
                },
                status:
                  provider === "claude"
                    ? ("missing" as const)
                    : provider === "pi"
                      ? ("partial" as const)
                      : ("ok" as const),
                scannedFiles: 1,
                skippedFiles: 0,
                malformedRecords: 0,
                distinctSessions: 1,
                message: "private",
              })),
              buckets: Array.from({ length: 51 }, (_, index) => ({
                day: history.sinceDay,
                provider: index === 0 ? ("codex" as const) : ("pi" as const),
                model: index === 0 ? "model" : "pi-" + index,
                sourcePath: "private",
                costUsd: 6,
                t3CostUsd: 4,
                cacheSavingsUsd: 8,
                pricedCachedInputTokens: 20,
                categoryCostUsd: { input: 2, cacheRead: 1, cacheWrite: 2, output: 1 },
                costSource: "modelPriced" as const,
                totals: {
                  uncachedInputTokens: 10,
                  cachedInputTokens: 20,
                  cacheCreationTokens: 5,
                  outputTokens: 3,
                  reasoningTokens: 1,
                },
                records: 2,
                unpricedRecords: 0,
                sessions: 1,
              })),
            });
          },
        }),
      ),
      (run) => Effect.andThen(TestClock.setTime(Date.UTC(2026, 11, 8)), run),
    ),
);
it.effect("t3_usage_read rejects invalid ranges and filters before scanning", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    for (const query of [
      { providers: ["pi" as const] },
      { history: { ...history, timeZone: "bad/zone" } },
      { history: { ...history, sinceDay: UsageDay.make("2026-02-30") } },
      { history: { ...history, sinceDay: UsageDay.make("2023-01-01") } },
    ]) {
      const result = (yield* toolkit
        .handle("t3_usage_read", query)
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      expect(result).toMatchObject({ code: "invalid_request" });
    }
  }).pipe(Effect.provide(layerEnvironment())),
);
it.effect("t3_usage_read refuses unlinked MCP clients before scanning", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    for (const target of [{}, { environmentId: EnvironmentId.make("peer") }]) {
      const result = (yield* toolkit
        .handle("t3_usage_read", { ...target, history })
        .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
      expect(result).toMatchObject({
        code: "capability_denied",
        message: "Usage history requires a T3 agent or linked environment.",
      });
    }
  }).pipe(Effect.provide(layerEnvironment({ client }))),
);
it.effect("t3_usage_read sends an hourly day and redacts scan errors", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = (yield* toolkit
      .handle("t3_usage_read", { history: "24h" })
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(result).toMatchObject({ code: "orchestration_error" });
    expect(JSON.stringify(result)).not.toContain("private");
  }).pipe(
    Effect.provide(
      layerEnvironment({
        readSummary: (input: UsageSummaryInput) => {
          expect(input).toMatchObject({
            resolution: "hour",
            sinceTime: "1969-12-31T00:00:00.000Z",
            untilTime: "1970-01-01T00:00:00.000Z",
          });
          return Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "private" }));
        },
      }),
    ),
  ),
);
it.effect("environment preferences round-trip server settings without exposing credentials", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const listed = (yield* toolkit
      .handle("t3_settings_list", {})
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(listed).toMatchObject({
      categories: {
        Maintenance: expect.arrayContaining(["agentFeedback"]),
        Providers: expect.arrayContaining(["idleCompaction"]),
        Threads: expect.arrayContaining(["textGenerationModelSelection"]),
      },
      outsideSettings: expect.arrayContaining(["usagePriceOverrides"]),
    });
    expect(listed).not.toMatchObject({
      categories: { Providers: expect.arrayContaining(["textGenerationModelSelection"]) },
    });
    const models = (yield* toolkit
      .handle("t3_settings_read", {
        category: "Threads",
        fields: ["defaultModelSelection", "fallbackModelSelection", "textGenerationModelSelection"],
      })
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(models).toEqual({
      preferences: {
        defaultModelSelection: DEFAULT_SERVER_SETTINGS.defaultModelSelection,
        fallbackModelSelection: DEFAULT_SERVER_SETTINGS.fallbackModelSelection,
        textGenerationModelSelection: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection,
      },
      lockedPreferences: [],
    });
    const cleared = (yield* toolkit
      .handle("t3_settings_update", {
        category: "Threads",
        defaultModelSelection: null,
        fallbackModelSelection: null,
      })
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(cleared).toMatchObject({ defaultModelSelection: null, fallbackModelSelection: null });
    const wrongPage = (yield* toolkit
      .handle("t3_settings_read", { category: "Voice", fields: ["agentFeedback"] })
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(wrongPage).toMatchObject({ code: "invalid_request" });
    const rejected = (yield* toolkit
      .handle("t3_settings_update", { category: "Voice", branchNamePrefix: "wrong" })
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(rejected).toMatchObject({ code: "invalid_request" });
    const updated = (yield* toolkit
      .handle("t3_settings_update", {
        setModelsHidden: [
          { provider: ProviderInstanceId.make("codex"), model: "second", hidden: true },
        ],
        setModelFavorites: [
          { provider: ProviderInstanceId.make("codex"), model: "first", favorite: true },
        ],
        keepAwakeWhileAgentsWork: false,
        autoUpdateProviders: true,
        speechAcceleration: "auto",
        storageCleanup: { logsAfterDays: 30 },
      })
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(updated).toMatchObject({
      keepAwakeWhileAgentsWork: false,
      autoUpdateProviders: true,
      storageCleanup: { logsAfterDays: 30 },
      branchNamePrefix: "preserved",
      providerModelPreferences: {
        codex: { hiddenModels: ["second"], modelOrder: ["second", "first"] },
        claude: { hiddenModels: ["old"], modelOrder: ["old"] },
      },
      favorites: [
        { provider: "claude", model: "kept" },
        { provider: "codex", model: "first" },
      ],
    });
    const read = EnvironmentHandlers.preferences(
      yield* (yield* Settings.ServerSettingsService).getSettings,
    );
    expect(read).toEqual(updated);
    const filtered = (yield* toolkit
      .handle("t3_settings_read", { category: "Maintenance", fields: ["storageCleanup"] })
      .pipe(Stream.unwrap, Stream.runCollect)).at(-1)?.result;
    expect(filtered).toEqual({
      preferences: { storageCleanup: read.storageCleanup },
      lockedPreferences: [],
    });
    expect(JSON.stringify(read)).not.toContain("private-token");
    expect(updated).not.toHaveProperty("cloudSpeechCredentials");
    expect(updated).not.toHaveProperty("requireConnectDeviceApproval");
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          branchNamePrefix: "preserved",
          providerModelPreferences: {
            [ProviderInstanceId.make("codex")]: {
              hiddenModels: [],
              modelOrder: ["second", "first"],
            },
            [ProviderInstanceId.make("claude")]: { hiddenModels: ["old"], modelOrder: ["old"] },
          },
          favorites: [{ provider: ProviderInstanceId.make("claude"), model: "kept" }],
          cloudSpeechCredentials: {
            ...DEFAULT_SERVER_SETTINGS.cloudSpeechCredentials,
            openai: "private-token",
          },
        },
      }),
    ),
  ),
);
const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:preferences"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Preferences",
        workspaceRoot: "/workspace/preferences",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:preferences"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:preferences"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:preferences:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* eventSink.write({ events });
  }),
);

const layerEnvironment = (
  overrides: {
    readonly readSummary?: UsageService["Service"]["readSummary"];
    readonly client?: McpInvocationContext.McpClientCaller;
    readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly settings?: Partial<ServerSettings>;
  } = {},
) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    providerRegistry: ProviderRegistryMock.layer([
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "1970-01-01T00:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "1970-01-01T00:00:00.000Z",
          credentialFingerprint: "private",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 15,
              resetsAt: "1970-01-08T00:00:00.000Z",
              windowDurationMins: 10080,
            },
          ],
        },
      },
    ]),
    prefix: "t3-mcp-environment-",
    name: "mcp-environment",
    environmentDescriptor: {
      environmentId,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(overrides.settings === undefined ? {} : { settings: overrides.settings }),
  });
  const layerSupport = seedState.pipe(Layer.provideMerge(layerBase));
  const layerSecrets =
    overrides.consumeSecret === undefined
      ? layerSupport
      : Layer.effect(
          SecretRequests.SecretRequests,
          Effect.map(SecretRequests.SecretRequests, (real) =>
            SecretRequests.SecretRequests.of({
              ...real,
              consume: overrides.consumeSecret!,
            }),
          ),
        ).pipe(Layer.provideMerge(layerSupport));
  const layerSignIn = Layer.merge(
    layerSecrets,
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(layerSecrets),
    ),
  );

  return McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerUsageSources(
          [
            {
              kind: "http",
              label: "HTTP",
              id: UsageLimitSourceId.make("private-id"),
              checkedAt: "1970-01-01T00:00:00.000Z",
              endpoint: "https://private.example",
              accounts: [],
              quotaAccounts: [
                {
                  id: "private-account",
                  label: "team",
                  windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 20 }],
                },
              ],
            },
          ],
          overrides.readSummary,
        ),

        layerSignIn,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:preferences",
          thread: overrides.client
            ? undefined
            : {
                threadId,
                providerSessionId: "provider:preferences",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
          client: overrides.client,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        HostResources.layer.pipe(
          Layer.provide(NativeTelemetryClient.layerTest()),
          Layer.provide(layerSignIn),
        ),
      ),
    ),
  );
};

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
    const saved = yield* settings.getSettings;
    expect(saved.mcpServers).toEqual({
      linear: {
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
            { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
          ],
          oauth: {
            clientId: "lin-client",
            clientSecret: { value: "client-secret", sensitive: true },
          },
        },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        consumeSecret: (input) =>
          input.ref === ref
            ? Effect.succeed("lin-secret")
            : input.ref === clientRef
              ? Effect.succeed("client-secret")
              : Effect.die("unexpected secretRef"),
      }),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () => {
  const existing = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    expect((yield* settings.getSettings).mcpServers.linear).toEqual(existing);
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: { linear: existing },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    const saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers).toEqual({
      linear,
      docs: { enabled: false },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      layerEnvironment({
        settings: {
          mcpServers: {
            docs: {
              enabled: true,
              transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
            },
          },
          projectSettingsOverrides: {
            [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
          },
        },
      }),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(layerEnvironment())),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});
