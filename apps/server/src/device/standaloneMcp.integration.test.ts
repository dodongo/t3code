import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import {
  DeviceConfiguration,
  deviceConfigurationFromSettings,
  DeviceEnvironment,
} from "@dotfiles/device/DeviceEnvironment";
import * as Queue from "effect/Queue";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { realTest } from "../../testkit/realTest.ts";
import { createGuardedHttpServer } from "../httpResponseErrorGuard.ts";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { deviceAccessOff } from "./deviceAccess.ts";
import fixture from "../mcp/testFixtures/t3-device-tools.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";

import * as DeviceService from "@dotfiles/device/DeviceService";
import type { DeviceHost, DeviceHostAgentReady } from "@dotfiles/device/DeviceHost";
import * as Scope from "effect/Scope";
import {
  StandaloneConfiguration,
  standaloneConfigurationLayer,
  serveDevice as serveCore,
} from "@dotfiles/device/DeviceServer";
import { deviceEndpointPath, readDeviceEndpoint } from "@dotfiles/device/deviceEndpoint";
import * as NodeURL from "node:url";
import { t3Devices as devices } from "./standaloneMcp.ts";
import { t3DeviceConfigurationLayer } from "./t3DeviceConfiguration.ts";
import { deviceRpcRoutes } from "./deviceRpcServer.ts";
import { deviceServerBuild } from "./deviceServerBuild.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import * as Sqlite from "../persistence/Sqlite.ts";

const serveDeviceCore = <E, R>(layer: Layer.Layer<DeviceService.DeviceService, E, R>) =>
  Effect.flatMap(ServerConfig, (config) =>
    serveCore(layer, {
      ...config,
      version: deviceServerBuild,
      accessOffReason: deviceAccessOff().reason,
      routes: deviceRpcRoutes,
    }),
  );
const encodeDeviceConfiguration = Schema.encodeEffect(DeviceConfiguration);

const serveDevice = <E, R>(layer: Layer.Layer<DeviceService.DeviceService, E, R>) =>
  serveDeviceCore(layer).pipe(
    Effect.provide(Layer.mergeAll(t3DeviceConfigurationLayer, FetchHttpClient.layer)),
  );

const waitForEndpoint = (path: string) =>
  readDeviceEndpoint(path).pipe(
    Effect.retry(Schedule.spaced("100 millis")),
    Effect.timeout("15 seconds"),
    Effect.provideService(Clock.Clock, Context.get(Context.empty(), Clock.Clock)),
  );

const waitForHostEndpoint = (path: string) =>
  waitForEndpoint(path).pipe(
    Effect.flatMap(({ hostToken, ...endpoint }) =>
      hostToken === undefined
        ? Effect.die("The endpoint has no host token")
        : Effect.succeed({ ...endpoint, hostToken }),
    ),
  );

const tools = ["device_list", "device_open", "device_close", "device_screenshot"];

const deviceSession = Effect.fn("deviceSession")(function* (
  port: number,
  token: string,
  root: string | undefined,
) {
  const client = yield* HttpClient.HttpClient;
  const url = `http://127.0.0.1:${port}/mcp`;
  let sessionId: string | undefined;
  const send = (message: object, bearer = token) =>
    Effect.gen(function* () {
      const response = yield* client.execute(
        HttpClientRequest.post(url, {
          headers: {
            authorization: `Bearer ${bearer}`,
            accept: "application/json, text/event-stream",
            ...(root === undefined ? {} : { "mcp-workspace-root": encodeURIComponent(root) }),
            ...(sessionId === undefined
              ? {}
              : {
                  "mcp-session-id": sessionId,
                  "mcp-protocol-version": "2025-06-18",
                }),
          },
        }).pipe(HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message })),
      );
      sessionId ??= response.headers["mcp-session-id"];
      const body = yield* response.text;
      return { status: response.status, reply: body === "" ? undefined : JSON.parse(body) };
    });
  const initialized = yield* send({
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    },
  });
  expect(initialized.status).toBe(200);
  expect(sessionId).toBeDefined();
  expect((yield* send({ method: "notifications/initialized" })).status).toBe(202);
  expect(initialized.reply.result.protocolVersion).toBe("2025-06-18");
  return { send, url, sessionId: sessionId! };
});

const holdLease = Effect.fn(function* (url: string, headers: Record<string, string>) {
  const client = yield* HttpClient.HttpClient;
  const leaseReady = yield* Deferred.make<void>();
  const lease = yield* client.get(url, { headers }).pipe(
    Effect.flatMap((response) =>
      response.stream.pipe(
        Stream.tap(() => Deferred.succeed(leaseReady, undefined)),
        Stream.runDrain,
      ),
    ),
    Effect.forkScoped,
  );
  yield* Deferred.await(leaseReady).pipe(Effect.timeout("2 seconds"));
  return lease;
});

const toolCall = (id: number, name: string, args: object = {}) => ({
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

const enabledConfiguration = {
  ...deviceConfigurationFromSettings(DEFAULT_SERVER_SETTINGS),
  enableDeviceSupport: true,
  enableAgentDeviceAccess: true,
};

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("shared device MCP", (it) => {
  realTest(
    it.effect.each([
      {
        name: "support off",
        settings: '{"enableAgentDeviceAccess":true,"enableDeviceSupport":false}',
        locked: false,
      },
      {
        name: "access off",
        settings: '{"enableAgentDeviceAccess":false,"enableDeviceSupport":true}',
        locked: false,
      },
      {
        name: "access locked off",
        settings: '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true}',
        locked: true,
      },
      { name: "invalid settings", settings: "{invalid", locked: false },
      {
        name: "invalid settings over enabling defaults",
        settings: "{invalid",
        locked: false,
        defaultsOn: true,
      },
      {
        name: "a project override, with no project",
        settings:
          '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true,"projectSettingsOverrides":{"project-1":{"enableAgentDeviceAccess":true}}}',
        locked: false,
      },
    ] as ReadonlyArray<{
      readonly name: string;
      readonly settings: string;
      readonly locked: boolean;
      readonly defaultsOn?: boolean;
    }>),
  )("$name", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
      yield* fs.writeFileString(config.settingsPath, scenario.settings);
      const messages = [
        {
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        },
        { method: "notifications/initialized" },
        { id: 1, method: "tools/list" },
        ...tools.map((name, index) => ({
          id: index + 2,
          method: "tools/call",
          params: { name, arguments: {} },
        })),
      ];
      const server = serveDevice(devices).pipe(
        Effect.provideService(ServerConfig, config),
        Effect.provide(
          ManagedPolicy.layerTest(
            scenario.locked
              ? {
                  schemaVersion: 1,
                  organization: "Example Corp",
                  settings: { enableAgentDeviceAccess: { value: false, locked: true } },
                }
              : scenario.defaultsOn
                ? {
                    schemaVersion: 1,
                    organization: "Example Corp",
                    settings: {
                      enableAgentDeviceAccess: { value: true, locked: false },
                      enableDeviceSupport: { value: true, locked: false },
                    },
                  }
                : undefined,
          ),
        ),
        Effect.scoped,
      );
      yield* server.pipe(Effect.forkScoped);
      const { token, port } = yield* waitForEndpoint(yield* deviceEndpointPath(config.stateDir));
      const client = yield* HttpClient.HttpClient;
      const url = `http://127.0.0.1:${port}/mcp`;
      let sessionId: string | undefined;
      const send = (message: object, bearer = token) =>
        Effect.gen(function* () {
          const response = yield* client.execute(
            HttpClientRequest.post(url, {
              headers: {
                authorization: `Bearer ${bearer}`,
                accept: "application/json, text/event-stream",
                "mcp-workspace-root": encodeURIComponent(baseDir),
                ...(sessionId === undefined
                  ? {}
                  : { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" }),
              },
            }).pipe(HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message })),
          );
          sessionId ??= response.headers["mcp-session-id"];
          const body = yield* response.text;
          const value =
            body
              .split("\n")
              .find((line) => line.startsWith("data:"))
              ?.slice(5) ?? body;
          return {
            status: response.status,
            result: value.length > 0 ? JSON.parse(value) : undefined,
          };
        });
      expect((yield* send(messages[0]!, "wrong-token")).status).toBe(401);
      const unauthenticated = yield* client.post(url, {
        headers: { accept: "application/json, text/event-stream" },
      });
      expect(unauthenticated.status).toBe(401);
      const responses = (yield* Effect.forEach(messages, (message) => send(message))).flatMap(
        (response) => response.result ?? [],
      );
      const enabledSettings = '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true}';
      yield* fs.writeFileString(config.settingsPath, enabledSettings);
      responses.push(
        (yield* send({
          id: 6,
          method: "tools/call",
          params: { name: "device_screenshot", arguments: {} },
        })).result,
      );
      expect(responses.find((response) => response.id === 0)?.result.protocolVersion).toBe(
        "2025-06-18",
      );
      expect(JSON.stringify(responses.find((response) => response.id === 1)?.result)).toBe(
        JSON.stringify(fixture),
      );
      for (const [index, name] of tools.entries()) {
        const result = responses.find((response) => response.id === index + 2)?.result;
        expect(result?.isError, name).toBe(true);
        expect(result?.content, name).toEqual([{ type: "text", text: deviceAccessOff().message }]);
      }
      const retryResult = responses.find((response) => response.id === 6)?.result;
      expect(retryResult?.structuredContent.error).toEqual({
        _tag: "DeviceToolUnavailableError",
        operation: "screenshot",
        failureCount: 1,
        message: scenario.locked
          ? deviceAccessOff().message
          : "No device is open in this thread. Call device_open first.",
      });
      expect(yield* fs.readFileString(config.settingsPath)).toBe(enabledSettings);
      expect(yield* fs.exists(config.dbPath)).toBe(false);
      expect(yield* fs.exists(`${config.stateDir}/device/runtime`)).toBe(false);
    }).pipe(TestClock.withLive),
  );
});

realTest(it.effect)(
  "replaces a stale endpoint, admits one owner, and exits after its idle grace",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
      const endpoint = yield* deviceEndpointPath(config.stateDir);
      yield* fs.makeDirectory(`${config.stateDir}/device`, { recursive: true });
      yield* fs.writeFileString(
        endpoint,
        '{"pid":2147483647,"port":1,"token":"stale-token-that-is-no-longer-valid","version":"stale"}',
      );
      const run = serveDevice(devices).pipe(
        Effect.provideService(ServerConfig, config),
        Effect.provide(ManagedPolicy.layerTest(undefined)),
        Effect.scoped,
      );
      const owner = yield* run.pipe(Effect.forkScoped);
      const ready = yield* waitForEndpoint(endpoint);
      expect(ready.version).not.toBe("stale");
      expect(ready.pid).toBe(process.pid);
      const loser = yield* run.pipe(TestClock.withLive, Effect.forkScoped);
      yield* Fiber.join(loser).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
      expect(yield* waitForEndpoint(endpoint)).toEqual(ready);
      const client = yield* HttpClient.HttpClient;
      const premature = yield* client.execute(
        HttpClientRequest.post(`http://127.0.0.1:${ready.port}/mcp`, {
          headers: {
            authorization: `Bearer ${ready.token}`,
            accept: "application/json, text/event-stream",
            "mcp-workspace-root": encodeURIComponent(baseDir),
          },
        }).pipe(HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", id: 0, method: "ping" })),
      );
      expect(JSON.parse(yield* premature.text).error).toBeDefined();
      const { send, url, sessionId } = yield* deviceSession(ready.port, ready.token, baseDir);
      const headers = {
        authorization: `Bearer ${ready.token}`,
        "mcp-session-id": sessionId,
        "mcp-protocol-version": "2025-06-18",
      };
      const lease = yield* holdLease(url, headers);
      yield* TestClock.adjust("30 seconds");
      expect(yield* fs.exists(endpoint)).toBe(true);
      const listed = yield* send({ id: 2, method: "tools/list" });
      expect(JSON.stringify(listed.reply.result)).toBe(JSON.stringify(fixture));
      expect((yield* client.del(url, { headers })).status).toBe(204);
      yield* Fiber.interrupt(lease);
      yield* TestClock.adjust("29999 millis");
      yield* Effect.sleep("25 millis").pipe(TestClock.withLive);
      expect(yield* fs.exists(endpoint)).toBe(true);
      yield* TestClock.adjust("1 millis");
      yield* Fiber.join(owner).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
      expect(yield* fs.exists(endpoint)).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
);

realTest(it.effect)("closes a session whose lease never attaches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const endpoint = yield* deviceEndpointPath(config.stateDir);
    const owner = yield* serveDevice(devices).pipe(
      Effect.provideService(ServerConfig, config),
      Effect.provide(ManagedPolicy.layerTest(undefined)),
      Effect.scoped,
      Effect.forkScoped,
    );
    const { port, token } = yield* waitForEndpoint(endpoint);
    const client = yield* HttpClient.HttpClient;
    const response = yield* client
      .execute(
        HttpClientRequest.post(`http://127.0.0.1:${port}/mcp`, {
          headers: {
            authorization: `Bearer ${token}`,
            accept: "application/json, text/event-stream",
            "mcp-workspace-root": encodeURIComponent(baseDir),
          },
        }).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
          }),
        ),
      )
      .pipe(TestClock.withLive);
    yield* response.text.pipe(TestClock.withLive);
    expect(response.headers["mcp-session-id"]).toBeDefined();
    yield* TestClock.adjust("35 seconds");
    yield* readDeviceEndpoint(endpoint);
    yield* TestClock.adjust("29999 millis");
    yield* Effect.sleep("25 millis").pipe(TestClock.withLive);
    expect(yield* fs.exists(endpoint)).toBe(true);
    yield* TestClock.adjust("1 millis");
    yield* Fiber.join(owner).pipe(Effect.timeout("2 seconds"), TestClock.withLive);
    expect(yield* fs.exists(endpoint)).toBe(false);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  ),
);

realTest(it.live)("takes ownership once a stopping server releases its lock", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const endpoint = yield* deviceEndpointPath(config.stateDir);
    yield* fs.makeDirectory(`${config.stateDir}/device`, { recursive: true });
    const probed = yield* Deferred.make<void>();
    const stoppingServer = yield* Layer.build(
      HttpRouter.serve(
        HttpRouter.add(
          "GET",
          "/mcp",
          Deferred.succeed(probed, undefined).pipe(
            Effect.as(HttpServerResponse.empty({ status: 503 })),
          ),
        ),
        { disableLogger: true },
      ).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(createGuardedHttpServer, { host: "127.0.0.1", port: 0 }),
        ),
      ),
    );
    const { address } = Context.get(stoppingServer, HttpServer.HttpServer);
    if (address._tag !== "InetAddressV4") return yield* Effect.die("Expected an IPv4 listener");
    yield* fs.writeFileString(
      endpoint,
      `{"pid":1,"port":${address.port},"token":"${"x".repeat(32)}","version":"stopping"}`,
    );
    const stopping = yield* Scope.make();
    yield* holdServerOwnershipLock(`${config.stateDir}/device/ownership`).pipe(
      Scope.provide(stopping),
    );
    yield* serveDevice(devices).pipe(
      Effect.provideService(ServerConfig, config),
      Effect.provide(ManagedPolicy.layerTest(undefined)),
      Effect.scoped,
      Effect.forkScoped,
    );
    yield* Deferred.await(probed).pipe(Effect.timeout("2 seconds"));
    yield* Scope.close(stopping, Exit.void);
    expect((yield* waitForEndpoint(endpoint)).version).not.toBe("stopping");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  ),
);

realTest(it.live)("ends open session leases at once when the server stops", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const endpoint = yield* deviceEndpointPath(config.stateDir);
    const owner = yield* serveDevice(devices).pipe(
      Effect.provideService(ServerConfig, config),
      Effect.provide(ManagedPolicy.layerTest(undefined)),
      Effect.scoped,
      Effect.forkScoped,
    );
    const ready = yield* waitForEndpoint(endpoint);
    const { url, sessionId } = yield* deviceSession(ready.port, ready.token, baseDir);
    const lease = yield* holdLease(url, {
      authorization: `Bearer ${ready.token}`,
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-06-18",
    });
    yield* Fiber.interrupt(owner).pipe(Effect.timeout("2 seconds"));
    expect(Exit.isSuccess(yield* Fiber.await(lease).pipe(Effect.timeout("1 second")))).toBe(true);
    expect(yield* fs.exists(endpoint)).toBe(false);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  ),
);

realTest(it.live)("stops within its budget when releasing opened devices hangs", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    yield* fs.writeFileString(
      config.settingsPath,
      '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true}',
    );
    const releasing = yield* Deferred.make<void>();
    const finishReleases = yield* Deferred.make<void>();
    const ready: DeviceHostAgentReady = {
      nodePath: process.execPath,
      hub: { origin: "http://device.test" },
      devices: {
        list: Effect.succeed({
          detail: undefined,
          devices: ["emulator-5554", "emulator-5556"].map((id) => ({
            id,
            name: "Pixel",
            version: "36",
            platform: "android" as const,
            booted: false,
            physical: false,
          })),
        }),
        boot: (device) => Effect.succeed(device.id),
        attach: () => Effect.void,
        shutdown: () => Effect.void,
        screenshot: () => Effect.succeed(new Uint8Array()),
      },
      agentDevice: { baseUrl: "http://device.test", token: "test", entryPath: "/agent-device" },
      releaseAgentSession: () =>
        Deferred.succeed(releasing, undefined).pipe(Effect.andThen(Deferred.await(finishReleases))),
      run: () => Effect.succeed({ stdout: " V....D libx264", stderr: "", code: 0 }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    const host: DeviceHost["Service"] = {
      id: "local",
      label: "Local",
      summary: Effect.succeed({
        id: "local",
        label: "Local",
        kind: "local",
        hubInstalled: true,
        agentDeviceInstalled: true,
        platforms: [{ platform: "android", available: true }],
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady: () => Effect.succeed(ready),
      current: Effect.succeed(ready),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
    const deviceLayer = Layer.effect(
      DeviceService.DeviceService,
      DeviceService.makeWithHosts(
        new Map([[host.id, host]]),
        undefined,
        () => Effect.succeed("/agent-device.json"),
        undefined,
        {
          bind: ({ session }) => Effect.succeed(`/agent-device/${session}`),
          prune: () => Effect.void,
        },
      ),
    );
    const endpoint = yield* deviceEndpointPath(config.stateDir);
    const owner = yield* serveDevice(deviceLayer).pipe(
      Effect.provideService(ServerConfig, config),
      Effect.provide(ManagedPolicy.layerTest(undefined)),
      Effect.scoped,
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() => Deferred.succeed(finishReleases, undefined));
    const ready_ = yield* waitForEndpoint(endpoint);
    const { send, url, sessionId } = yield* deviceSession(ready_.port, ready_.token, baseDir);
    const lease = yield* holdLease(url, {
      authorization: `Bearer ${ready_.token}`,
      "mcp-session-id": sessionId,
      "mcp-protocol-version": "2025-06-18",
    });
    const opened = yield* send(toolCall(1, "device_open", { deviceId: "emulator-5554" }));
    expect(opened.reply.result.isError, JSON.stringify(opened.reply)).not.toBe(true);
    const deleting = yield* deviceSession(ready_.port, ready_.token, baseDir);
    const other = yield* deleting.send(toolCall(1, "device_open", { deviceId: "emulator-5556" }));
    expect(other.reply.result.isError, JSON.stringify(other.reply)).not.toBe(true);
    const client = yield* HttpClient.HttpClient;
    const deleted = yield* client
      .del(deleting.url, {
        headers: {
          authorization: `Bearer ${ready_.token}`,
          "mcp-session-id": deleting.sessionId,
          "mcp-protocol-version": "2025-06-18",
        },
      })
      .pipe(Effect.forkScoped);
    yield* Deferred.await(releasing).pipe(Effect.timeout("1 second"));
    const stopped = yield* Fiber.interrupt(owner).pipe(Effect.forkScoped);
    expect(Exit.isSuccess(yield* Fiber.await(lease).pipe(Effect.timeout("500 millis")))).toBe(true);
    const late = yield* client.execute(
      HttpClientRequest.post(url, {
        headers: {
          authorization: `Bearer ${ready_.token}`,
          accept: "application/json, text/event-stream",
          "mcp-workspace-root": encodeURIComponent(baseDir),
        },
      }).pipe(
        HttpClientRequest.bodyJsonUnsafe({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "late", version: "1" },
          },
        }),
      ),
    );
    expect(late.status).toBe(503);
    yield* Fiber.join(stopped).pipe(Effect.timeout("2 seconds"));
    yield* Fiber.await(deleted).pipe(Effect.timeout("500 millis"));
    expect(yield* fs.exists(endpoint)).toBe(false);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  ),
);

realTest(it.live)("fails at once when the ownership lock cannot be opened", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const directory = `${config.stateDir}/device`;
    yield* fs.makeDirectory(`${directory}/server-owner.sqlite`, { recursive: true });
    const exit = yield* serveDevice(devices).pipe(
      Effect.provideService(ServerConfig, config),
      Effect.provide(ManagedPolicy.layerTest(undefined)),
      Effect.scoped,
      Effect.timeout("2 seconds"),
      Effect.exit,
    );
    expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("ServerOwnershipError");
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

realTest(it.live)(
  "binds each caller's workspace and releases only the disconnected caller's devices",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped();
      const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
      yield* fs.writeFileString(
        config.settingsPath,
        '{"enableAgentDeviceAccess":true,"enableDeviceSupport":true}',
      );
      const released: string[] = [];
      const bootedFrom = new Map<string, string | undefined>();
      const hasReleased = yield* Deferred.make<void>();
      const booting = yield* Deferred.make<void>();
      const bootInterrupted = yield* Deferred.make<void>();
      const run = () => Effect.succeed({ stdout: " V....D libx264", stderr: "", code: 0 });
      const ready: DeviceHostAgentReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: {
          list: Effect.succeed({
            detail: undefined,
            devices: ["emulator-5554", "emulator-5556", "emulator-5558"].map((id) => ({
              id,
              name: "Pixel",
              version: "36",
              platform: "android" as const,
              booted: false,
              physical: false,
            })),
          }),
          boot: (device, context) =>
            device.id === "emulator-5558"
              ? Deferred.succeed(booting, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(bootInterrupted, undefined)),
                )
              : Effect.sync(() => {
                  bootedFrom.set(device.id, context?.workspaceRoot);
                  return device.id;
                }),
          attach: () => Effect.void,
          shutdown: () => Effect.void,
          screenshot: () => Effect.succeed(new Uint8Array()),
        },
        agentDevice: { baseUrl: "http://device.test", token: "test", entryPath: "/agent-device" },
        releaseAgentSession: (session) =>
          Effect.sync(() => {
            released.push(session);
            Deferred.doneUnsafe(hasReleased, Exit.void);
          }),
        run,
        helpers: { serveSimAxSettings: null, serveSimCli: null },
      };
      const host: DeviceHost["Service"] = {
        id: "local",
        label: "Local",
        summary: Effect.succeed({
          id: "local",
          label: "Local",
          kind: "local",
          hubInstalled: true,
          agentDeviceInstalled: true,
          platforms: [{ platform: "android", available: true }],
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.succeed(ready),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const deviceLayer = Layer.effect(
        DeviceService.DeviceService,
        DeviceService.makeWithHosts(
          new Map([[host.id, host]]),
          undefined,
          () => Effect.succeed("/agent-device.json"),
          undefined,
          {
            bind: ({ session }) => Effect.succeed(`/agent-device/${session}`),
            prune: () => Effect.void,
          },
        ),
      );
      yield* serveDevice(deviceLayer).pipe(
        Effect.provideService(ServerConfig, config),
        Effect.provide(ManagedPolicy.layerTest(undefined)),
        Effect.scoped,
        Effect.forkScoped,
      );
      const { port, token } = yield* waitForEndpoint(yield* deviceEndpointPath(config.stateDir));
      const url = `http://127.0.0.1:${port}/mcp`;
      const client = yield* HttpClient.HttpClient;
      const headers = (id?: string, workspaceRoot?: string) => ({
        authorization: `Bearer ${token}`,
        accept: "application/json, text/event-stream",
        ...(workspaceRoot === undefined
          ? {}
          : { "mcp-workspace-root": encodeURIComponent(workspaceRoot) }),
        ...(id === undefined ? {} : { "mcp-session-id": id, "mcp-protocol-version": "2025-06-18" }),
      });
      const post = (message: object, id?: string, workspaceRoot?: string, extraHeaders = {}) =>
        client.execute(
          HttpClientRequest.post(url, {
            headers: { ...headers(id, workspaceRoot), ...extraHeaders },
          }).pipe(HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message })),
        );
      const initialize = {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        },
      };
      expect((yield* post(initialize)).status).toBe(400);
      expect((yield* post(initialize, undefined, "relative/root")).status).toBe(400);
      expect(
        (yield* post(initialize, undefined, undefined, {
          "t3-device-workspace-root": encodeURIComponent(baseDir),
        })).status,
      ).toBe(400);
      const start = Effect.fn(function* (workspaceRoot: string) {
        const response = yield* post(initialize, undefined, workspaceRoot);
        yield* response.text;
        const id = response.headers["mcp-session-id"]!;
        yield* post({ method: "notifications/initialized" }, id).pipe(
          Effect.flatMap((reply) => reply.text),
        );
        return id;
      });
      const open = (id: string, deviceId: string) =>
        post(
          {
            id: 2,
            method: "tools/call",
            params: {
              name: "device_open",
              arguments: { deviceId, platform: "android" },
            },
          },
          id,
        ).pipe(Effect.flatMap((reply) => reply.text));
      const connect = Effect.fn(function* (deviceId: string, workspaceRoot: string) {
        const id = yield* start(workspaceRoot);
        const opened = yield* open(id, deviceId);
        const result = JSON.parse(opened).result;
        expect(result.isError, opened).not.toBe(true);
        return { id, session: result.structuredContent.agentDevice.session };
      });
      const a = yield* connect("emulator-5554", "/work/a with spaces");
      const b = yield* connect("emulator-5556", "/work/b");
      expect(a.session).not.toBe(b.session);
      expect(Object.fromEntries(bootedFrom)).toEqual({
        "emulator-5554": "/work/a with spaces",
        "emulator-5556": "/work/b",
      });
      const c = yield* start("/work/c");
      const cLease = yield* holdLease(url, headers(c));
      yield* open(c, "emulator-5558").pipe(Effect.ignore, Effect.forkScoped);
      yield* Deferred.await(booting).pipe(Effect.timeout("2 seconds"));
      yield* Fiber.interrupt(cLease);
      yield* Deferred.await(bootInterrupted).pipe(Effect.timeout("2 seconds"));
      yield* Fiber.interrupt(yield* holdLease(url, headers(a.id)));
      yield* Deferred.await(hasReleased).pipe(Effect.timeout("2 seconds"));
      expect(released).toEqual([a.session]);
      expect((yield* client.del(url, { headers: headers(b.id) })).status).toBe(204);
      expect(released).toEqual([a.session, b.session]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
);

const simlockHost = {
  kind: "simlock",
  id: "pool",
  label: "Device pool",
  gatewayUrl: "https://simlock.test:4700",
  agentToken: "agent-token-fixture",
  maxLeases: 2,
  maxLeaseMinutes: 60,
} as const;

const buildEnvironment = (config: ServerConfig["Service"]) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const services = yield* Layer.buildWithScope(
      standaloneConfigurationLayer({
        ...config,
        version: deviceServerBuild,
        accessOffReason: deviceAccessOff().reason,
        routes: deviceRpcRoutes,
      }).pipe(
        Layer.provide(t3DeviceConfigurationLayer),
        Layer.provide(ManagedPolicy.layerTest(undefined)),
        Layer.provide(Layer.succeed(ServerConfig, config)),
      ),
      scope,
    );
    const store = Context.get(services, StandaloneConfiguration);
    yield* store.sourceChanges.pipe(
      Stream.runForEach(() =>
        store
          .readSourceChange(true)
          .pipe(
            Effect.flatMap((settings) =>
              settings === undefined ? Effect.void : store.replace(settings),
            ),
          ),
      ),
      Effect.forkIn(scope),
    );
    return { scope, environment: Context.get(services, DeviceEnvironment) };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "device MCP state",
  (it) => {
    realTest(it.effect)("reads the tokens T3 Code saved in its secret store", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        yield* Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          yield* service.updateSettings({ simlockDeviceHosts: [simlockHost] });
        }).pipe(
          Effect.provide(
            ServerSettings.layer.pipe(
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(ManagedPolicy.layerTest(undefined)),
              Layer.provide(Layer.fresh(Sqlite.layerMemory)),
              Layer.provide(Layer.succeed(ServerConfig, config)),
            ),
          ),
        );
        expect(yield* fs.readFileString(config.settingsPath)).not.toContain(simlockHost.agentToken);
        const { scope, environment } = yield* buildEnvironment(config);
        const settings = yield* environment.getSettings;
        expect(settings.simlockDeviceHosts[0]?.agentToken).toBe(simlockHost.agentToken);
        yield* Scope.close(scope, Exit.void);
      }),
    );

    realTest(it.effect)("reads device tokens when another saved secret cannot be read", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        yield* Effect.gen(function* () {
          const service = yield* ServerSettings.ServerSettingsService;
          yield* service.updateSettings({
            enableDeviceSupport: true,
            enableAgentDeviceAccess: true,
            simlockDeviceHosts: [simlockHost],
            providerInstances: {
              [ProviderInstanceId.make("codex_personal")]: {
                driver: ProviderDriverKind.make("codex"),
                environment: [{ name: "FOO", value: "stored-foo", sensitive: true }],
                config: {},
              },
            },
          });
        }).pipe(
          Effect.provide(
            ServerSettings.layer.pipe(
              Layer.provide(ServerSecretStore.layer),
              Layer.provide(ManagedPolicy.layerTest(undefined)),
              Layer.provide(Layer.fresh(Sqlite.layerMemory)),
              Layer.provide(Layer.succeed(ServerConfig, config)),
            ),
          ),
        );
        const unrelated = `${config.secretsDir}/provider-env-Y29kZXhfcGVyc29uYWw-Rk9P.bin`;
        yield* fs.remove(unrelated);
        yield* fs.makeDirectory(unrelated);
        const { scope, environment } = yield* buildEnvironment(config);
        const settings = yield* environment.getSettings;
        expect(settings.enableAgentDeviceAccess).toBe(true);
        expect(settings.simlockDeviceHosts[0]?.agentToken).toBe(simlockHost.agentToken);
        yield* Scope.close(scope, Exit.void);
      }),
    );

    realTest(it.effect)(
      "standaloneConfigurationLayer: uses the T3 state directory across server runs",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped();
          const config = yield* resolveCliAuthConfig(
            { baseDir: Option.some(baseDir) },
            Option.none(),
          );
          const build = Effect.map(buildEnvironment(config), ({ scope, environment }) => ({
            scope,
            stateDir: environment.stateDir,
          }));
          const first = yield* build;
          const second = yield* build;
          expect(first.stateDir).toBe(second.stateDir);
          expect(first.stateDir).toBe(config.stateDir);
          yield* Scope.close(first.scope, Exit.void);
          yield* Scope.close(second.scope, Exit.void);
          expect(yield* fs.exists(first.stateDir)).toBe(true);
        }),
    );
  },
);

realTest(it.live)("follows a symlinked settings file when its target is replaced", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const targetDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const target = `${targetDir}/settings.json`;
    yield* fs.writeFileString(target, JSON.stringify({ simlockDeviceHosts: [simlockHost] }));
    yield* fs.makeDirectory((yield* Path.Path).dirname(config.settingsPath), {
      recursive: true,
    });
    yield* fs.symlink(target, config.settingsPath);
    const { scope, environment } = yield* buildEnvironment(config);
    const changes = yield* environment.subscribeChanges.pipe(Scope.provide(scope));
    const next = yield* Stream.runHead(changes).pipe(Effect.forkScoped);
    const replaceTarget = fs
      .writeFileString(`${targetDir}/settings.json.tmp`, "{}")
      .pipe(Effect.andThen(fs.rename(`${targetDir}/settings.json.tmp`, target)));
    const settings = yield* replaceTarget.pipe(
      Effect.andThen(Fiber.join(next).pipe(Effect.timeout("250 millis"))),
      Effect.retry({ times: 20 }),
    );
    expect(Option.map(settings, (value) => value.simlockDeviceHosts)).toEqual(Option.some([]));
    yield* Scope.close(scope, Exit.void);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
  ),
);

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("host device configuration", (it) => {
  realTest(it.effect)(
    "hides and rejects device_configure from agents without changing their tool list",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        yield* serveDeviceCore(devices).pipe(
          Effect.provideService(ServerConfig, config),
          Effect.scoped,
          Effect.forkScoped,
        );
        const { port, token, hostToken } = yield* waitForHostEndpoint(
          yield* deviceEndpointPath(config.stateDir),
        );
        const { send: agent } = yield* deviceSession(port, token, baseDir);
        const rootless = yield* HttpClient.HttpClient.pipe(
          Effect.flatMap((client) =>
            client.execute(
              HttpClientRequest.post(`http://127.0.0.1:${port}/mcp`, {
                headers: {
                  authorization: `Bearer ${token}`,
                  accept: "application/json, text/event-stream",
                },
              }).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  jsonrpc: "2.0",
                  id: 0,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "test", version: "1" },
                  },
                }),
              ),
            ),
          ),
        );
        expect(rootless.status).toBe(400);
        const { send: host } = yield* deviceSession(port, hostToken, undefined);
        const list = { id: 1, method: "tools/list" };
        expect(JSON.stringify((yield* agent(list)).reply.result)).toBe(JSON.stringify(fixture));
        expect(
          (yield* host(list)).reply.result.tools.map((tool: { name: string }) => tool.name).sort(),
        ).toEqual([...tools, "device_configure"].sort());
        const configure = toolCall(2, "device_configure", enabledConfiguration);
        expect((yield* agent(configure)).reply.error?.message).toContain("device_configure");
        expect((yield* agent(configure, hostToken)).status).toBe(404);
        expect((yield* host(configure, token)).status).toBe(404);
        expect(
          (yield* agent(toolCall(3, "device_screenshot"))).reply.result.content[0].text,
        ).toContain("until a host configures the device server");
      }).pipe(TestClock.withLive),
  );

  realTest(it.effect)(
    "round-trips materialized EAS and Simlock tokens without returning them or accepting invalid payloads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        const environment = yield* Deferred.make<DeviceEnvironment["Service"]>();
        const running = yield* Deferred.make<DeviceService.DeviceService["Service"]>();
        const simlockRequest = yield* Deferred.make<string | undefined>();
        const expoRequest = yield* Deferred.make<string | undefined>();
        const outbound = HttpClient.make((request) =>
          (request.url.startsWith("https://simlock.test:")
            ? Deferred.succeed(simlockRequest, request.headers.authorization)
            : Deferred.succeed(expoRequest, request.headers.authorization)
          ).pipe(
            Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }))),
          ),
        );
        const deviceLayer = devices.pipe(
          Layer.provideMerge(
            Layer.effectDiscard(
              Effect.flatMap(DeviceService.DeviceService, (value) =>
                Deferred.succeed(running, value),
              ),
            ).pipe(Layer.provide(devices)),
          ),
          Layer.provideMerge(
            Layer.effectDiscard(
              Effect.flatMap(DeviceEnvironment, (value) => Deferred.succeed(environment, value)),
            ),
          ),
        );
        yield* serveDeviceCore(deviceLayer).pipe(
          Effect.provideService(HttpClient.HttpClient, outbound),
          Effect.provideService(ServerConfig, config),
          Effect.scoped,
          Effect.forkScoped,
        );
        const { port, hostToken } = yield* waitForHostEndpoint(
          yield* deviceEndpointPath(config.stateDir),
        );
        const { send: host } = yield* deviceSession(port, hostToken, baseDir);
        const easToken = "eas-secret-fixture";
        const settings = {
          ...enabledConfiguration,
          easDeviceHosts: [
            {
              kind: "eas" as const,
              id: "expo",
              label: "Expo",
              accessToken: easToken,
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
          simlockDeviceHosts: [simlockHost],
        };
        const payload = yield* encodeDeviceConfiguration(settings);
        const pushed = yield* host(toolCall(1, "device_configure", payload));
        expect(pushed.reply.result.content).toEqual([
          { type: "text", text: "Device configuration applied." },
        ]);
        const store = yield* Deferred.await(environment);
        const stored = yield* store.getSettings;
        expect(stored.easDeviceHosts[0]?.accessToken).toBe(easToken);
        expect(stored.simlockDeviceHosts[0]?.agentToken).toBe(simlockHost.agentToken);
        expect(yield* Deferred.await(simlockRequest).pipe(Effect.timeout("2 seconds"))).toBe(
          `Bearer ${simlockHost.agentToken}`,
        );
        const service = yield* Deferred.await(running);
        yield* service.easAccount({ hostId: "expo" }).pipe(Effect.exit);
        expect(yield* Deferred.await(expoRequest).pipe(Effect.timeout("2 seconds"))).toBe(
          `Bearer ${easToken}`,
        );
        const invalid = yield* host(
          toolCall(2, "device_configure", {
            ...payload,
            enableDeviceSupport: "true",
            easDeviceHosts: [],
          }),
        );
        expect(invalid.reply.error?.message).toContain("Invalid device configuration");
        expect(JSON.stringify(invalid)).not.toContain(simlockHost.agentToken);
        expect(yield* store.getSettings).toEqual(stored);
      }).pipe(TestClock.withLive),
  );

  realTest(it.effect.each(["host push", "T3 settings edit"] as const))(
    "%s serves enabled settings on the first call and stops the agent daemon and hosts on disable",
    (source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped();
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        );
        const stopped = yield* Queue.unbounded<string>();
        const fakeHost: DeviceHost["Service"] = {
          id: "local",
          label: "Local",
          summary: Effect.succeed({
            id: "local",
            label: "Local",
            kind: "local",
            hubInstalled: true,
            agentDeviceInstalled: true,
            platforms: [{ platform: "ios", available: true }],
          }),
          platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
          ensureReady: () => Effect.die("Unexpected host start"),
          ensureAgentReady: () => Effect.die("Unexpected agent start"),
          current: Effect.succeed(null),
          stop: Queue.offer(stopped, "host").pipe(Effect.asVoid),
          stopAgent: Queue.offer(stopped, "agent").pipe(Effect.asVoid),
        };
        const layer = Layer.effect(
          DeviceService.DeviceService,
          DeviceService.makeWithHosts(new Map([[fakeHost.id, fakeHost]])),
        );
        if (source === "T3 settings edit") {
          yield* fs.writeFileString(config.settingsPath, JSON.stringify(enabledConfiguration));
        }
        const server = source === "T3 settings edit" ? serveDevice(layer) : serveDeviceCore(layer);
        yield* server.pipe(
          Effect.provideService(ServerConfig, config),
          Effect.provide(ManagedPolicy.layerTest(undefined)),
          Effect.scoped,
          Effect.forkScoped,
        );
        const { port, token, hostToken } = yield* waitForHostEndpoint(
          yield* deviceEndpointPath(config.stateDir),
        );
        const { send: agent } = yield* deviceSession(port, token, baseDir);
        const { send: host } = yield* deviceSession(port, hostToken, baseDir);
        const apply = (settings: DeviceConfiguration) =>
          source === "T3 settings edit"
            ? fs.writeFileString(config.settingsPath, JSON.stringify(settings))
            : host(toolCall(1, "device_configure", settings)).pipe(
                Effect.map(({ reply }) => {
                  expect(reply.result.content[0].text).toBe("Device configuration applied.");
                }),
              );
        if (source === "host push") yield* apply(enabledConfiguration);
        const screenshot = toolCall(2, "device_screenshot");
        expect((yield* agent(screenshot)).reply.result.content[0].text).toContain(
          "No device is open",
        );
        yield* apply({ ...enabledConfiguration, enableAgentDeviceAccess: false });
        expect(yield* Queue.take(stopped).pipe(Effect.timeout("2 seconds"))).toBe("agent");
        expect((yield* agent(screenshot)).reply.result.content[0].text).toBe(
          deviceAccessOff().message,
        );
        yield* apply({
          ...enabledConfiguration,
          enableDeviceSupport: false,
          enableAgentDeviceAccess: false,
        });
        expect(yield* Queue.take(stopped).pipe(Effect.timeout("2 seconds"))).toBe("host");
        expect((yield* agent(screenshot)).reply.result.content[0].text).toBe(
          deviceAccessOff().message,
        );
      }).pipe(TestClock.withLive),
  );
});

it.live("keeps T3 settings and the secret store out of the device core import graph", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const seen = new Set<string>();
    const pending = [NodeURL.fileURLToPath(import.meta.resolve("@dotfiles/device/DeviceServer"))];
    while (pending.length > 0) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      expect(path.basename(file)).not.toMatch(
        /^(?:serverSettings|ServerSecretStore|t3DeviceConfiguration)\.[jt]s$/,
      );
      const content = yield* fs.readFileString(file);
      expect(content).not.toMatch(
        /\b(?:readServerSettingsFromDisk|readSettingsFileFromDisk|materializeStoredSecrets|watchSettingsFile|ServerSecretStore)\b/,
      );
      for (const [, specifier] of content.matchAll(
        /(?:\bfrom\s+|\bimport\s*\(?\s*)["'](\.[^"']+\.[jt]s)["']/g,
      )) {
        if (specifier !== undefined) pending.push(path.resolve(path.dirname(file), specifier));
      }
    }
    expect(seen.size).toBeGreaterThan(1);
  }).pipe(Effect.provide(NodeServices.layer)),
);
