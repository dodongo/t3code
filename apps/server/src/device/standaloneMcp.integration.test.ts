import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Queue from "effect/Queue";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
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
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
  HttpServerResponse,
} from "effect/http";
import { createGuardedHttpServer } from "../httpResponseErrorGuard.ts";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ServerConfig } from "../config.ts";
import { deviceAccessOff } from "./deviceAccess.ts";
import fixture from "../mcp/testFixtures/t3-device-tools.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";
import { DeviceEnvironment } from "@t3tools/device/DeviceEnvironment";
import * as DeviceService from "@t3tools/device/DeviceService";
import type { DeviceHost, DeviceHostAgentReady } from "@t3tools/device/DeviceHost";
import * as Scope from "effect/Scope";
import { devices, standaloneEnvironment } from "./standaloneMcp.ts";
import { runDeviceShim } from "../cli/deviceShim.ts";
import { serveDevice } from "./deviceServe.ts";
import {
  deviceEndpointPath,
  readDeviceEndpoint,
  waitForDeviceEndpoint,
} from "../cli/deviceEndpoint.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";

const waitForEndpoint = (path: string) => Effect.promise(() => waitForDeviceEndpoint(path));

const tools = ["device_list", "device_open", "device_close", "device_screenshot"];

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("shared device MCP", (it) => {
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
  }>)("$name", (scenario) =>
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
      const { token, port } = yield* waitForEndpoint(deviceEndpointPath(config.stateDir));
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
                "t3-device-workspace-root": encodeURIComponent(baseDir),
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
      expect(yield* fs.exists(`${config.stateDir}/device/runtime`)).toBe(true);
    }).pipe(TestClock.withLive),
  );
});

it.effect("replaces a stale endpoint, admits one owner, and exits after its idle grace", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const endpoint = deviceEndpointPath(config.stateDir);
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
    const input = yield* Queue.unbounded<string, Cause.Done>();
    const output = yield* Queue.unbounded<string>();
    const stdin = yield* NodeStream.toReadable(Stream.fromQueue(input));
    const shim = yield* Effect.promise(() =>
      runDeviceShim(
        {
          endpointPath: endpoint,
          serveArgs: ["--base-dir", config.baseDir],
          workspaceRoot: baseDir,
        },
        {
          stdin,
          write: (line) => {
            Queue.offerUnsafe(output, line);
          },
        },
      ),
    ).pipe(Effect.forkScoped);
    const request = (message: object) =>
      Queue.offer(input, `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).pipe(
        Effect.andThen(Queue.take(output)),
      );
    const initialized = yield* request({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-shim", version: "1" },
      },
    });
    expect(JSON.parse(initialized).result.protocolVersion).toBe("2025-06-18");
    yield* Queue.offer(input, '{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    yield* TestClock.adjust("30 seconds");
    expect(yield* fs.exists(endpoint)).toBe(true);
    const listed = yield* request({ id: 2, method: "tools/list" });
    expect(JSON.stringify(JSON.parse(listed).result)).toBe(JSON.stringify(fixture));
    yield* Queue.end(input);
    yield* Fiber.join(shim).pipe(Effect.timeout("3 seconds"), TestClock.withLive);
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

it.effect("closes a session whose lease never attaches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const endpoint = deviceEndpointPath(config.stateDir);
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
            "t3-device-workspace-root": encodeURIComponent(baseDir),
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
    yield* Effect.promise(() => readDeviceEndpoint(endpoint));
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

it.live("takes ownership once a stopping server releases its lock", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const endpoint = deviceEndpointPath(config.stateDir);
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

it.live("answers requests in flight when stdin closes and forwards protocol errors", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const endpoint = deviceEndpointPath(config.stateDir);
    yield* serveDevice(devices).pipe(
      Effect.provideService(ServerConfig, config),
      Effect.provide(ManagedPolicy.layerTest(undefined)),
      Effect.scoped,
      Effect.forkScoped,
    );
    yield* waitForEndpoint(endpoint);
    const stdin = yield* NodeStream.toReadable(
      Stream.fromIterable(
        [
          { id: 0, method: "ping" },
          {
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test-shim", version: "1" },
            },
          },
          { method: "notifications/initialized" },
          { id: 2, method: "tools/list" },
        ].map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
      ),
    );
    const output: string[] = [];
    yield* Effect.promise(() =>
      runDeviceShim(
        { endpointPath: endpoint, serveArgs: [], workspaceRoot: baseDir },
        { stdin, write: (line) => output.push(line) },
      ),
    );
    const replies = output.map((line) => JSON.parse(line));
    expect(replies.find((reply) => reply.id === 0)?.error).toBeDefined();
    expect(replies.find((reply) => reply.id === 1)?.result.protocolVersion).toBe("2025-06-18");
    expect(JSON.stringify(replies.find((reply) => reply.id === 2)?.result)).toBe(
      JSON.stringify(fixture),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  ),
);

it.live("fails at once when the ownership lock cannot be opened", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
    const directory = `${config.stateDir}/device`;
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o500 });
    yield* Effect.addFinalizer(() => fs.chmod(directory, 0o700).pipe(Effect.ignore));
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

it.live("stops waiting for initialize on a shutdown signal", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped();
    const posted = yield* Deferred.make<void>();
    const server = yield* Layer.build(
      HttpRouter.serve(
        Layer.mergeAll(
          HttpRouter.add("GET", "/mcp", HttpServerResponse.empty({ status: 200 })),
          HttpRouter.add(
            "POST",
            "/mcp",
            Deferred.succeed(posted, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        ),
        { disableLogger: true },
      ).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(createGuardedHttpServer, { host: "127.0.0.1", port: 0 }),
        ),
      ),
    );
    const { address } = Context.get(server, HttpServer.HttpServer);
    if (address._tag !== "InetAddressV4") return yield* Effect.die("Expected an IPv4 listener");
    const endpoint = `${baseDir}/endpoint.json`;
    yield* fs.writeFileString(
      endpoint,
      JSON.stringify({
        pid: process.pid,
        port: address.port,
        token: "x".repeat(32),
        version: "test",
      }),
    );
    const stdin = yield* NodeStream.toReadable(
      Stream.concat(
        Stream.make(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test-shim", version: "1" },
            },
          })}\n`,
        ),
        Stream.never,
      ),
    );
    const settled = yield* Deferred.make<void>();
    const shim = yield* Effect.promise((signal) =>
      runDeviceShim(
        { endpointPath: endpoint, serveArgs: [], workspaceRoot: baseDir },
        { stdin, write: () => {}, signal },
      ).finally(() => Deferred.doneUnsafe(settled, Exit.void)),
    ).pipe(Effect.forkScoped);
    yield* Deferred.await(posted).pipe(Effect.timeout("2 seconds"));
    yield* Fiber.interrupt(shim);
    yield* Deferred.await(settled).pipe(Effect.timeout("2 seconds"));
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer))),
);

it.live("binds each caller's workspace and releases only the disconnected caller's devices", () =>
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
    ).pipe(Layer.provide(standaloneEnvironment));
    yield* serveDevice(deviceLayer).pipe(
      Effect.provideService(ServerConfig, config),
      Effect.provide(ManagedPolicy.layerTest(undefined)),
      Effect.scoped,
      Effect.forkScoped,
    );
    const { port, token } = yield* waitForEndpoint(deviceEndpointPath(config.stateDir));
    const url = `http://127.0.0.1:${port}/mcp`;
    const client = yield* HttpClient.HttpClient;
    const headers = (id?: string, workspaceRoot?: string) => ({
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      ...(workspaceRoot === undefined
        ? {}
        : { "t3-device-workspace-root": encodeURIComponent(workspaceRoot) }),
      ...(id === undefined ? {} : { "mcp-session-id": id, "mcp-protocol-version": "2025-06-18" }),
    });
    const post = (message: object, id?: string, workspaceRoot?: string) =>
      client.execute(
        HttpClientRequest.post(url, { headers: headers(id, workspaceRoot) }).pipe(
          HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...message }),
        ),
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
    const holdLease = Effect.fn(function* (id: string) {
      const leaseReady = yield* Deferred.make<void>();
      const lease = yield* client.get(url, { headers: headers(id) }).pipe(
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
    const connect = Effect.fn(function* (deviceId: string, workspaceRoot: string) {
      const id = yield* start(workspaceRoot);
      const opened = yield* open(id, deviceId);
      const result = JSON.parse(opened).result;
      expect(result.isError, opened).not.toBe(true);
      return { id, session: result.structuredContent.agentDevice.session };
    });
    const a = yield* connect("emulator-5554", "/work/a");
    const b = yield* connect("emulator-5556", "/work/b");
    expect(a.session).not.toBe(b.session);
    expect(Object.fromEntries(bootedFrom)).toEqual({
      "emulator-5554": "/work/a",
      "emulator-5556": "/work/b",
    });
    const c = yield* start("/work/c");
    const cLease = yield* holdLease(c);
    yield* open(c, "emulator-5558").pipe(Effect.ignore, Effect.forkScoped);
    yield* Deferred.await(booting).pipe(Effect.timeout("2 seconds"));
    yield* Fiber.interrupt(cLease);
    yield* Deferred.await(bootInterrupted).pipe(Effect.timeout("2 seconds"));
    yield* Fiber.interrupt(yield* holdLease(a.id));
    yield* Deferred.await(hasReleased).pipe(Effect.timeout("2 seconds"));
    expect(released).toEqual([a.session]);
    expect((yield* client.del(url, { headers: headers(b.id) })).status).toBe(204);
    expect(released).toEqual([a.session, b.session]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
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
      standaloneEnvironment.pipe(
        Layer.provide(ManagedPolicy.layerTest(undefined)),
        Layer.provide(Layer.succeed(ServerConfig, config)),
      ),
      scope,
    );
    return { scope, environment: Context.get(services, DeviceEnvironment) };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "device MCP state",
  (it) => {
    it.effect("reads the tokens T3 Code saved in its secret store", () =>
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
              Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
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

    it.effect("keeps one fixed runtime directory across server runs", () =>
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
        expect(first.stateDir).toBe(`${config.stateDir}/device/runtime`);
        yield* Scope.close(first.scope, Exit.void);
        yield* Scope.close(second.scope, Exit.void);
        expect(yield* fs.exists(first.stateDir)).toBe(true);
      }),
    );
  },
);

it.live("follows a symlinked settings file when its target is replaced", () =>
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
