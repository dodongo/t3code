import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageDay, UsageTokenTotals, type UsageSummary } from "@t3tools/contracts/usage";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { realTest } from "../../testkit/realTest.ts";
import { runCliWith } from "../binCli.ts";
import { redactServerSettingsForClient } from "../serverSettings.ts";

const encodeConfig = Schema.encodeSync(ServerConfig);
const decodeClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ scopes: Schema.Array(Schema.String), iat: Schema.Number, exp: Schema.Number }),
  ),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const requestSchema = Schema.Struct({
  _tag: Schema.String,
  tag: Schema.optional(Schema.String),
  id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  payload: Schema.optional(Schema.Unknown),
});
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(requestSchema));
const summary: UsageSummary = {
  contractVersion: 6,
  readAt: "2026-09-26T00:00:00Z",
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-09-26"),
  untilDay: UsageDay.make("2026-09-26"),
  sources: [],
  pricing: { status: "unavailable", source: "test", fetchedAt: null, knownModels: 0 },
  scanDurationMs: 1,
  buckets: [
    {
      day: UsageDay.make("2026-09-26"),
      provider: "codex",
      model: "test-model",
      totals: {
        uncachedInputTokens: 10,
        cachedInputTokens: 20,
        cacheCreationTokens: 5,
        outputTokens: 8,
        reasoningTokens: 3,
      },
      costUsd: 0,
      cacheSavingsUsd: 0,
      costSource: "unpriced",
      records: 1,
      unpricedRecords: 1,
      sessions: 1,
    },
  ],
};
const limits = {
  checkedAt: summary.readAt,
  windows: [
    {
      id: "session",
      kind: "session" as const,
      label: "Session",
      usedPercent: 80,
      resetsAt: "2026-09-26T05:00:00Z",
    },
  ],
  resetCredits: { availableCount: 2, nextCreditId: "test-credit" },
};
const config: ServerConfig = {
  environment: {
    environmentId: EnvironmentId.make("test"),
    label: "Test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "test",
    capabilities: { repositoryIdentity: true, connectionProbe: true, usageLimitSources: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  cwd: "/tmp",
  keybindingsConfigPath: "/tmp/keybindings.json",
  keybindings: [],
  issues: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    usageLimitSources: {
      [UsageLimitSourceId.make("budget")]: {
        kind: "http",
        enabled: true,
        url: "http://localhost:9999/budget",
        managementKey: "",
      },
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy",
        enabled: true,
        url: "http://localhost:9999",
        managementKey: "",
      },
    },
  },
  providers: [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", email: "test@example.test" },
      checkedAt: summary.readAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: limits,
    },
  ],
};
const sources = [
  {
    id: UsageLimitSourceId.make("budget"),
    kind: "http",
    label: "Budget",
    checkedAt: summary.readAt,
    accounts: [],
    quotaAccounts: [{ id: "plan", label: "My plan", windows: limits.windows }],
  },
  {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "Test hub",
    checkedAt: summary.readAt,
    accounts: [
      { id: "duplicate", driver: "codex", email: "test@example.test", usageLimits: limits },
      { id: "hub-only", driver: "claude", usageLimits: limits },
    ],
  },
];

const runCli = (args: ReadonlyArray<string>) =>
  runCliWith(args, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  );

// A local RPC fixture, not provider data. All CLI parsing, transport and auth storage are real.
const setupServer = Effect.fn(function* (
  streamConfig: boolean | "empty" | "failure" | "delayed" | "stack" | "stack-failure" = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped();
  const requests: Array<typeof requestSchema.Type> = [];
  const sessions: Array<ReturnType<typeof decodeClaims>> = [];
  const reply = Promise.withResolvers<() => void>();
  let heartbeat = Promise.withResolvers<void>();
  const advance = Effect.fn(function* (seconds: number) {
    for (let elapsed = 0; elapsed < seconds; elapsed += 5) {
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => heartbeat.promise);
      heartbeat = Promise.withResolvers<void>();
    }
  });
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeWS.WebSocketServer>((resolve) => {
          const server: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
            { port: 0, host: "127.0.0.1" },
            () => {
              resolve(server);
            },
          );
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of server.clients) client.terminate();
            server.close(() => resolve());
          }),
      ),
  );
  server.on("connection", (socket, request) => {
    const url = new URL(request.url!, "http://localhost");
    assert.equal(
      url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM),
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    const httpUsageLimitSources =
      url.searchParams
        .get(CLIENT_CAPABILITIES_QUERY_PARAM)
        ?.split(",")
        .includes(HTTP_USAGE_LIMIT_SOURCES_CAPABILITY) ?? false;
    const payload = request.headers.authorization?.slice("Bearer ".length).split(".")[0] ?? "";
    sessions.push(decodeClaims(Buffer.from(payload, "base64url").toString("utf8")));
    socket.on("pong", () => heartbeat.resolve());
    socket.on("message", (data) => {
      const request = decodeRequest(data.toString());
      requests.push(request);
      if (request._tag === "Ping") {
        socket.send(encodeJson({ _tag: "Pong" }));
        socket.ping();
      }
      if (request._tag !== "Request") return;
      if (streamConfig === "empty" || streamConfig === "failure") {
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: request.id,
            exit:
              streamConfig === "empty"
                ? { _tag: "Success", value: null }
                : {
                    _tag: "Failure",
                    cause: [
                      {
                        _tag: "Fail",
                        error: {
                          _tag: "EnvironmentAuthorizationError",
                          message: "fixture denied",
                          requiredScope: "orchestration:read",
                        },
                      },
                    ],
                  },
          }),
        );
        return;
      }
      if (streamConfig === "stack" || streamConfig === "stack-failure") {
        const payload = request.payload as { instanceId?: string; refreshModels?: boolean };
        const providers = (
          [
            ["codex-stack", "codex", "authenticated"],
            ["antigravity", "antigravity", "unauthenticated"],
            ["pi", "pi", "unknown"],
            ["claude-other", "claudeAgent", "authenticated"],
          ] as const
        ).map(([id, driver, status]) => ({
          ...config.providers[0]!,
          instanceId: ProviderInstanceId.make(id),
          driver: ProviderDriverKind.make(driver),
          auth: { status, email: "test@example.test" },
          message: "https://private.example.test",
        }));
        const fail =
          (payload.refreshModels && payload.instanceId === undefined) ||
          payload.instanceId === "antigravity" ||
          (streamConfig === "stack-failure" && payload.instanceId === "codex-stack");
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: request.id,
            exit: fail
              ? {
                  _tag: "Failure",
                  cause: [
                    {
                      _tag: "Fail",
                      error: {
                        _tag: "ProviderSetupError",
                        instanceId: payload.instanceId ?? "antigravity",
                        operation: "refresh-models",
                        detail: "private error: https://private.example.test",
                      },
                    },
                  ],
                }
              : { _tag: "Success", value: { providers } },
          }),
        );
        return;
      }
      if (
        streamConfig === "delayed" &&
        (request.payload as { refreshModels?: boolean }).refreshModels
      ) {
        reply.resolve(() =>
          socket.send(
            encodeJson({
              _tag: "Exit",
              requestId: request.id,
              exit: { _tag: "Success", value: { providers: [] } },
            }),
          ),
        );
      } else if (streamConfig === true) {
        socket.send(
          encodeJson({
            _tag: "Chunk",
            requestId: request.id,
            values: [
              {
                version: 1,
                type: "snapshot",
                config: encodeConfig({
                  ...config,
                  settings: redactServerSettingsForClient(config.settings, {
                    secretReferences: false,
                    httpUsageLimitSources,
                  }),
                }),
              },
              { version: 1, type: "usageLimitSourcesUpdated", payload: { sources: [] } },
              {
                version: 1,
                type: "usageLimitSourcesUpdated",
                payload: { sources: sources.filter((source) => source.kind !== "http") },
              },
              { version: 1, type: "usageLimitSourcesUpdated", payload: { sources } },
            ],
          }),
        );
      } else {
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: request.id,
            exit: {
              _tag: "Success",
              value: request.tag === "server.refreshProviders" ? { providers: [] } : summary,
            },
          }),
        );
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const stateDir = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(stateDir, "server-runtime.json"),
    encodeJson({
      version: 1,
      pid: process.pid,
      port: address.port,
      origin: `http://127.0.0.1:${address.port}`,
      startedAt: summary.readAt,
    }),
  );
  return { baseDir, requests, sessions, advance, reply: Effect.promise(() => reply.promise) };
});
const decodeLimits = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      accounts: Schema.Array(
        Schema.Struct({
          limits: Schema.Struct({
            windows: Schema.Array(Schema.Struct({ remainingPercent: Schema.Number })),
            resetCredits: Schema.Struct({ availableCount: Schema.Number }),
          }),
        }),
      ),
      quotaSources: Schema.Array(
        Schema.Struct({
          accounts: Schema.Array(
            Schema.Struct({
              windows: Schema.Array(Schema.Struct({ remainingPercent: Schema.Number })),
            }),
          ),
        }),
      ),
      notices: Schema.Array(Schema.String),
    }),
  ),
);

const decodeTokens = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      totalTokens: Schema.Number,
      totals: UsageTokenTotals,
      buckets: Schema.Array(Schema.Unknown),
    }),
  ),
);

const decodeCost = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      costUsd: Schema.Number,
      unpricedRecords: Schema.Number,
      cacheSavingsStatus: Schema.String,
      costKind: Schema.String,
    }),
  ),
);

const testLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);

describe("t3 settings refresh-providers", () => {
  const refresh = (baseDir: string) =>
    runCli(["settings", "refresh-providers", "--base-dir", baseDir]);

  realTest(it.effect)("waits for a full refresh using only orchestration read access", () =>
    Effect.gen(function* () {
      const { baseDir, requests, sessions, reply, advance } = yield* setupServer("delayed");
      const running = yield* refresh(baseDir).pipe(Effect.forkScoped);
      const respond = yield* reply;
      yield* advance(45).pipe(Effect.raceFirst(Fiber.join(running)));
      respond();
      yield* Fiber.join(running);
      assert.isAbove(sessions[0]!.exp - sessions[0]!.iat, 300_000);
      assert.deepEqual(
        sessions.map((session) => session.scopes),
        [[AuthOrchestrationReadScope]],
      );
      assert.deepEqual(
        requests.filter((r) => r._tag === "Request").map(({ tag, payload }) => ({ tag, payload })),
        [
          { tag: "server.refreshProviders", payload: {} },
          {
            tag: "server.refreshProviders",
            payload: { refreshModels: true, omitProviders: true },
          },
        ],
      );
      assert.include((yield* TestConsole.logLines).join("\n"), "Refreshed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  realTest(it.effect)("times out a stalled refresh and revokes the CLI session", () =>
    Effect.gen(function* () {
      const { baseDir, reply, sessions, advance } = yield* setupServer("delayed");
      const running = yield* refresh(baseDir).pipe(Effect.result, Effect.forkScoped);
      yield* reply;
      yield* advance(295).pipe(Effect.raceFirst(Fiber.join(running)));
      yield* TestClock.adjust("5 seconds");
      const result = yield* Fiber.join(running);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.propertyVal(result.failure.cause, "_tag", "TimeoutError");
      assert.isAtLeast(sessions[0]!.exp - sessions[0]!.iat, 330_000);
      assert.notInclude((yield* TestConsole.logLines).join("\n"), "Refreshed");
      yield* runCli(["auth", "session", "list", "--base-dir", baseDir, "--json"]);
      assert.equal((yield* TestConsole.logLines).at(-1), "[]\n");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  realTest(it.effect)("skips a stopped server without creating state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      yield* refresh(baseDir);
      assert.deepEqual(yield* fs.readDirectory(baseDir), []);
      assert.include((yield* TestConsole.logLines).join("\n"), "not running");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  realTest(it.effect.each(["stack", "stack-failure"] as const))(
    "reports safe stack status with refresh mode %s",
    (mode) =>
      Effect.gen(function* () {
        const { baseDir, requests } = yield* setupServer(mode);
        const result = yield* Effect.result(refresh(baseDir));
        assert.equal(result._tag, mode === "stack" ? "Success" : "Failure");
        if (result._tag === "Failure") {
          assert.notInclude(String(result.failure.cause), "private error");
        }
        assert.sameDeepMembers(
          requests
            .filter((request) => request._tag === "Request")
            .map((request) => request.payload),
          [
            {},
            { instanceId: "codex-stack", refreshModels: true },
            { instanceId: "pi", refreshModels: true },
            { instanceId: "claude-other", refreshModels: true },
          ],
        );
        const output = (yield* TestConsole.logLines).join("\n");
        assert.include(
          output,
          mode === "stack" ? "codex-stack: signed in" : "codex-stack: unavailable/unknown",
        );
        assert.include(output, "claudeAgent: unavailable/unknown");
        assert.include(output, "antigravity: signed out");
        assert.include(output, "pi: unavailable/unknown");
        assert.include(output, 'On the host, open T3 and choose "Sign in to Agent Stack".');
        assert.notInclude(output, "claude-other");
        assert.notInclude(output, "test@example.test");
        assert.notInclude(output, "https://");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  realTest(it.effect)("reports a rejected refresh", () =>
    Effect.gen(function* () {
      const { baseDir } = yield* setupServer("failure");
      const result = yield* Effect.result(refresh(baseDir));
      assert.equal(result._tag, "Failure");
      assert.notInclude((yield* TestConsole.logLines).join("\n"), "Refreshed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("t3 usage", () => {
  it.effect("preserves domain errors and immediate RPC failure causes", () =>
    Effect.gen(function* () {
      for (const mode of ["empty", "failure"] as const) {
        const { baseDir } = yield* setupServer(mode);
        const result = yield* Effect.result(runCli(["usage", "limits", "--base-dir", baseDir]));
        assert.equal(result._tag, "Failure");
        if (result._tag !== "Failure") continue;
        if (mode === "empty")
          assert.include(String(result.failure), "did not return a limits snapshot");
        else assert.propertyVal(result.failure.cause, "message", "fixture denied");
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("rejects invalid and reversed date windows before opening the environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const invalid = yield* Effect.result(
        runCli(["usage", "tokens", "--base-dir", baseDir, "--since", "2026-02-30"]),
      );
      assert.equal(invalid._tag, "Failure");
      if (invalid._tag === "Failure") assert.include(String(invalid.failure), "ShowHelp");
      const reversed = yield* Effect.result(
        runCli([
          "usage",
          "cost",
          "--base-dir",
          baseDir,
          "--since",
          "2026-09-26",
          "--until",
          "2026-09-01",
        ]),
      );
      assert.equal(reversed._tag, "Failure");
      if (reversed._tag === "Failure")
        assert.include(String(reversed.failure), "--since must not be after --until");
      assert.deepEqual(yield* fs.readDirectory(baseDir), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect(
    "reads cached limits including hubs, deduplicates accounts and omits redemption actions",
    () =>
      Effect.gen(function* () {
        const { baseDir, requests, sessions } = yield* setupServer(true);
        yield* runCli(["usage", "limits", "--base-dir", baseDir]);
        const text = (yield* TestConsole.logLines).join("\n");
        const output = yield* decodeLimits(text);
        assert.deepEqual(
          sessions.map((session) => session.scopes),
          [[AuthOrchestrationReadScope]],
        );
        assert.equal(output.quotaSources[0]?.accounts[0]?.windows[0]?.remainingPercent, 20);
        assert.equal(output.accounts.length, 2);
        assert.equal(output.accounts[0]?.limits.windows[0]?.remainingPercent, 20);
        assert.equal(output.accounts[0]?.limits.resetCredits.availableCount, 2);
        assert.notInclude(text, "redeem");
        assert.notInclude(text, "test-credit");
        assert.deepEqual(
          requests.filter((r) => r._tag === "Request").map((r) => r.tag),
          ["subscribeServerConfig"],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("reads token totals over RPC without double-counting reasoning", () =>
    Effect.gen(function* () {
      const { baseDir, requests, sessions } = yield* setupServer();
      yield* runCli([
        "usage",
        "tokens",
        "--base-dir",
        baseDir,
        "--since",
        "2026-09-01",
        "--until",
        "2026-09-26",
      ]);
      const output = yield* decodeTokens((yield* TestConsole.logLines).join("\n"));
      assert.equal(output.totalTokens, 43);
      assert.deepEqual(
        sessions.map((session) => session.scopes),
        [[AuthDiagnosticsReadScope]],
      );
      assert.equal(sessions[0]!.exp - sessions[0]!.iat, 60_000);
      assert.equal(output.totals.reasoningTokens, 3);
      assert.equal(output.buckets.length, 1);
      assert.deepEqual(requests.find((r) => r._tag === "Request")?.payload, {
        sinceDay: "2026-09-01",
        untilDay: "2026-09-26",
        timeZone: "UTC",
      });
      assert.deepEqual(
        requests.filter((r) => r._tag === "Request").map((r) => r.tag),
        ["server.getUsageSummary"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("reports unpriced records instead of presenting missing costs as complete", () =>
    Effect.gen(function* () {
      const { baseDir, requests } = yield* setupServer();
      yield* runCli(["usage", "cost", "--base-dir", baseDir]);
      const output = yield* decodeCost((yield* TestConsole.logLines).join("\n"));
      assert.equal(output.costUsd, 0);
      assert.equal(output.unpricedRecords, 1);
      assert.equal(output.cacheSavingsStatus, "unavailable");
      assert.equal(output.costKind, "api-equivalent");
      assert.deepEqual(
        requests.filter((r) => r._tag === "Request").map((r) => r.tag),
        ["server.getUsageSummary"],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("reports a stopped server without creating runtime state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const result = yield* Effect.result(runCli(["usage", "limits", "--base-dir", baseDir]));
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure")
        assert.include(String(result.failure), "running T3 Code server");
      assert.isFalse(yield* fs.exists(path.join(baseDir, "userdata", "statev2.sqlite")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("rejects destructive commands before touching local state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      for (const args of [
        ["reset"],
        ["limits", "reset"],
        ["limits", "--consume-reset"],
        ["cost", "--set-price", "1"],
      ]) {
        const result = yield* Effect.result(runCli(["usage", ...args, "--base-dir", baseDir]));
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") assert.include(String(result.failure), "ShowHelp");
      }
      assert.deepEqual(yield* fs.readDirectory(baseDir), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
