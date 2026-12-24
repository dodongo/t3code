import {
  DeviceEnvironment,
  deviceConfigurationFromSettings,
} from "@dotfiles/device/DeviceEnvironment";
import type { DeviceHost, DeviceHostAgentReady } from "@dotfiles/device/DeviceHost";
import * as DeviceService from "@dotfiles/device/DeviceService";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { DeviceServiceState } from "@dotfiles/device/schemas";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { layerTest, ServerConfig } from "../config.ts";
import * as NetAddress from "effect/net/NetAddress";
import { deviceRpcRoutes } from "./deviceRpcServer.ts";
import { deviceServerBuild } from "./deviceServerBuild.ts";
import { deviceAccessOff } from "./deviceAccess.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { DeviceClient, layerLocal } from "./DeviceClient.ts";
import { DeviceHostRpcs } from "./DeviceHostRpcs.ts";
import {
  DeviceListener,
  DeviceOwnership,
  serveDevice,
  type DeviceTransportOptions,
} from "@dotfiles/device/DeviceServer";
import { t3DeviceConfigurationLayer } from "./t3DeviceConfiguration.ts";

const png = Schema.decodeSync(Schema.Uint8ArrayFromBase64)(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jY9kAAAAASUVORK5CYII=",
);
const deviceIds = ["emulator-5554", "emulator-5556", "emulator-5558"];
const hub = { origin: "http://device.test" };

const makeFixture = Effect.fnUntraced(function* (beforeClose: Effect.Effect<void> = Effect.void) {
  const config = yield* ServerConfig;
  const published = yield* Deferred.make<void>();
  const stateDir = yield* Deferred.make<string>();
  const ready: DeviceHostAgentReady = {
    nodePath: "/bin/node",
    hub,
    devices: {
      list: Effect.succeed({
        detail: undefined,
        devices: deviceIds.map((id) => ({
          id,
          name: "Pixel",
          version: "36",
          platform: "android",
          booted: true,
          physical: false,
        })),
      }),
      boot: (device) => Effect.succeed(device.id),
      attach: () => Effect.void,
      shutdown: () => Effect.void,
      screenshot: () => Effect.succeed(png),
    },
    agentDevice: { baseUrl: hub.origin, token: "test", entryPath: "/agent-device" },
    releaseAgentSession: () => Effect.void,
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
  const closedThreads: ThreadId[] = [];
  const device = Layer.effect(
    DeviceService.DeviceService,
    Effect.tap(DeviceEnvironment, (environment) =>
      Deferred.succeed(stateDir, environment.stateDir),
    ).pipe(
      Effect.andThen(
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
      ),
      Effect.map((service) => ({
        ...service,
        close: (input: Parameters<typeof service.close>[0]) =>
          Effect.sync(() => closedThreads.push(input.threadId)).pipe(
            Effect.andThen(beforeClose),
            Effect.andThen(service.close(input)),
          ),
      })),
    ),
  );
  const settings = new Map<string, string>([
    [config.settingsPath, '{"enableDeviceSupport":true,"enableAgentDeviceAccess":true}'],
  ]);
  let revision = 0;
  const directory: FileSystem.File.Info = {
    type: "Directory",
    mode: 0o700,
    dev: 1n,
    size: ByteSize.bytes(0),
    mtime: Option.none(),
    atime: Option.none(),
    birthtime: Option.none(),
    ino: Option.none(),
    nlink: Option.none(),
    uid: Option.none(),
    gid: Option.none(),
    rdev: Option.none(),
    blksize: Option.none(),
    blocks: Option.none(),
  };
  const files = FileSystem.makeNoop({
    exists: (path) => Effect.sync(() => settings.has(path)),
    readFileString: (path) => Effect.fromNullishOr(settings.get(path)).pipe(Effect.orDie),
    writeFileString: (path, value) =>
      Effect.sync(() => {
        settings.set(path, value);
      }),
    makeDirectory: () => Effect.void,
    chmod: () => Effect.void,
    lstat: () => Effect.succeed(directory),
    stat: () =>
      Effect.sync(() => ({
        ...directory,
        type: "File" as const,
        mtime: Option.some(DateTime.toDateUtc(DateTime.makeUnsafe(revision))),
      })),
    remove: (path) =>
      Effect.sync(() => {
        settings.delete(path);
      }),
    rename: (from, to) =>
      Effect.sync(() => {
        settings.set(to, settings.get(from)!);
        settings.delete(from);
      }).pipe(Effect.andThen(Deferred.succeed(published, undefined)), Effect.asVoid),
  });
  const transport = yield* Deferred.make<{
    readonly options: DeviceTransportOptions;
    readonly mcp: (request: Request) => Promise<Response>;
    readonly request: (
      url: string,
      init?: RequestInit,
      upgrade?: Socket.Socket,
    ) => Effect.Effect<import("effect/http/HttpServerResponse").HttpServerResponse>;
  }>();
  const captured = yield* Deferred.make<DeviceTransportOptions>();
  const clock = yield* Clock.Clock;
  const address = yield* Effect.fromResult(NetAddress.inetAddressV4(NetAddress.ipv4Loopback, 1));
  const listener = HttpServer.make({
    address,
    serve: <E>(
      http: Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        E,
        HttpServerRequest.HttpServerRequest | Scope.Scope
      >,
      middleware?: HttpMiddleware.HttpMiddleware,
    ) =>
      Effect.gen(function* () {
        const options = yield* Deferred.await(captured);
        yield* Deferred.succeed(transport, {
          options,
          mcp: HttpEffect.toWebHandlerWith<
            never,
            HttpServerRequest.HttpServerRequest | Scope.Scope
          >(Context.make(Clock.Clock, clock))(http, middleware),
          request: (url, init, upgrade) =>
            Effect.scoped(
              http.pipe(
                Effect.provideService(
                  HttpServerRequest.HttpServerRequest,
                  Object.create(
                    HttpServerRequest.fromWeb(new Request(`http://device.test${url}`, init)),
                    upgrade === undefined ? {} : { upgrade: { value: Effect.succeed(upgrade) } },
                  ),
                ),
                Effect.orDie,
              ),
            ),
        });
      }),
  });
  const owner = yield* serveDevice(device, {
    ...config,
    version: deviceServerBuild,
    accessOffReason: deviceAccessOff().reason,
    routes: (options) =>
      deviceRpcRoutes(options).pipe(
        Layer.provide(Layer.effectDiscard(Deferred.succeed(captured, options))),
      ),
  }).pipe(
    Effect.provideService(DeviceListener, Layer.succeed(HttpServer.HttpServer, listener)),
    Effect.provide(
      t3DeviceConfigurationLayer.pipe(Layer.provide(ManagedPolicy.layerTest(undefined))),
    ),
    Effect.provideService(FileSystem.FileSystem, files),
    Effect.provideService(DeviceOwnership, () => Effect.void),
    Effect.scoped,
    Effect.forkScoped,
  );
  const { options, request, mcp } = yield* Effect.raceFirst(
    Deferred.await(transport).pipe(Effect.tap(() => Deferred.await(published))),
    Fiber.join(owner).pipe(
      Effect.andThen(Effect.die("Device server exited before publishing its endpoint")),
    ),
  );
  const local = yield* Effect.service(DeviceClient).pipe(
    Effect.provide(
      layerLocal.pipe(Layer.provide(Layer.succeed(DeviceService.DeviceService, options.device))),
    ),
  );
  const listenerScope = yield* Effect.scope;
  const connect = Effect.gen(function* () {
    const incoming = new TransformStream<Uint8Array>(
      undefined,
      { highWaterMark: 16 },
      { highWaterMark: 16 },
    );
    const outgoing = new TransformStream<Uint8Array>(
      undefined,
      { highWaterMark: 16 },
      { highWaterMark: 16 },
    );
    const client = yield* Socket.fromTransformStream(
      Effect.succeed({ readable: outgoing.readable, writable: incoming.writable }),
    );
    const serverSocket = yield* Socket.fromTransformStream(
      Effect.succeed({ readable: incoming.readable, writable: outgoing.writable }),
    );
    const disconnected = yield* Deferred.make<never, Socket.SocketError>();
    const server = Socket.make({
      reader: serverSocket.reader.pipe(
        Effect.map((reader) => ({
          ...reader,
          pull: Effect.raceFirst(reader.pull, Deferred.await(disconnected)),
        })),
      ),
      writer: serverSocket.writer,
    });
    const connection = yield* request(
      "/rpc",
      { headers: { authorization: `Bearer ${options.hostToken}` } },
      server,
    ).pipe(Effect.forkIn(listenerScope));
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(
          Layer.mergeAll(Layer.succeed(Socket.Socket, client), RpcSerialization.layerJson),
        ),
      ),
    );
    const rpc = yield* RpcClient.make(DeviceHostRpcs).pipe(Effect.provideContext(protocol));
    yield* Effect.raceFirst(
      rpc.hubRoute({ hubPath: "/", search: "" }),
      Fiber.join(connection).pipe(
        Effect.flatMap((response) => Effect.die(`RPC connection ended: status ${response.status}`)),
      ),
    );
    yield* Effect.addFinalizer(() =>
      Deferred.fail(
        disconnected,
        new Socket.SocketError({
          reason: new Socket.SocketCloseError({ code: 1000 }),
        }),
      ).pipe(Effect.asVoid),
    );
    return { rpc, connection };
  });
  return {
    config,
    options,
    closedThreads,
    owner,
    request,
    mcp,
    connect,
    local,
    settings,
    changeSettingsFile: (value: string) =>
      Effect.sync(() => {
        settings.set(config.settingsPath, value);
        revision++;
      }),
    openMcpSession: Effect.promise(() =>
      mcp(
        new Request("http://device.test/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${options.token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-workspace-root": encodeURIComponent(config.baseDir),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 0,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
          }),
        }),
      ),
    ),
    stateDir: yield* Deferred.await(stateDir),
  };
});

const fixture = makeFixture();

const initialize = (
  server: Effect.Success<typeof fixture>,
  owner?: string,
  root = "/workspace",
  host = false,
) =>
  Effect.promise(() =>
    server.mcp(
      new Request("http://device.test/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${host ? server.options.hostToken : server.options.token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-workspace-root": encodeURIComponent(root),
          ...(owner === undefined ? {} : { "mcp-session-owner": owner }),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        }),
      }),
    ),
  );

const openAgentSession = Effect.fnUntraced(function* (
  server: Effect.Success<typeof fixture>,
  owner?: string,
  root?: string,
) {
  const response = yield* initialize(server, owner, root);
  expect(response.status).toBe(200);
  const id = response.headers.get("mcp-session-id");
  if (id === null) return yield* Effect.die("Missing MCP session id");
  const headers = {
    authorization: `Bearer ${server.options.token}`,
    "mcp-session-id": id,
    "mcp-protocol-version": "2025-06-18",
  };
  const lease = yield* Effect.promise(() =>
    server.mcp(new Request("http://device.test/mcp", { headers })),
  );
  expect(lease.status).toBe(200);
  const body = lease.body;
  if (body === null) return yield* Effect.die("Missing lease body");
  const reader = body.getReader();
  yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel()));
  expect((yield* Effect.promise(() => reader.read())).done).toBe(false);
  return {
    id,
    openDevice: Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        server.mcp(
          new Request("http://device.test/mcp", {
            method: "POST",
            headers: {
              ...headers,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "device_open", arguments: { deviceId: deviceIds[0] } },
            }),
          }),
        ),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.text())).toContain('"isError":false');
    }),
    endLease: Effect.promise(() => reader.cancel()),
    remove: Effect.promise(() =>
      server.mcp(new Request("http://device.test/mcp", { method: "DELETE", headers })),
    ).pipe(Effect.tap((result) => Effect.sync(() => expect(result.status).toBe(204)))),
  };
});

it.layer(
  Layer.mergeAll(NodeCrypto.layer, Path.layer).pipe(
    Layer.provideMerge(
      layerTest("/workspace", "/t3-home").pipe(
        Layer.provide(
          Layer.mergeAll(
            Path.layer,
            FileSystem.layerNoop({
              makeDirectory: () => Effect.void,
              exists: () => Effect.succeed(true),
            }),
          ),
        ),
      ),
    ),
  ),
)("serveDevice", (it) => {
  it.effect.each(["DELETE", "lease end", "overlap"] as const)(
    "keeps the same device thread across same-owner sessions (%s)",
    (mode) =>
      Effect.gen(function* () {
        const server = yield* fixture;
        const a = yield* openAgentSession(server, "harness%2Fone", "/first");
        const thread = ThreadId.make("harness/one");
        expect(yield* server.options.caller(a.id).requireDeviceAccess).toBe(thread);
        yield* a.openDevice;
        expect(yield* server.options.device.sessionsForThread(thread)).toHaveLength(1);
        const closeA = mode === "lease end" ? a.endLease : a.remove;
        if (mode !== "overlap") {
          yield* closeA;
          expect(server.options.isHost(a.id)).toBeUndefined();
          yield* TestClock.adjust("5 seconds");
        }
        const b = yield* openAgentSession(server, "harness%2Fone", "/second");
        expect(b.id).not.toBe(a.id);
        expect(yield* server.options.caller(b.id).requireDeviceAccess).toBe(thread);
        expect(yield* server.options.caller(b.id).workspaceRoot(thread)).toBe("/second");
        yield* b.openDevice;
        expect(yield* server.options.device.sessionsForThread(ThreadId.make(b.id))).toHaveLength(0);
        if (mode === "overlap") yield* closeA;
        yield* TestClock.adjust("10 seconds");
        expect(server.closedThreads).toEqual([]);
        expect(yield* server.options.caller(b.id).requireDeviceAccess).toBe(thread);
        yield* b.endLease;
        yield* TestClock.adjust("10 seconds");
        expect(server.closedThreads).toEqual([thread]);
      }),
  );

  it.effect("waits for an in-flight thread close before opening a reconnect", () =>
    Effect.gen(function* () {
      const finishClose = yield* Deferred.make<void>();
      const server = yield* makeFixture(Deferred.await(finishClose));
      const thread = ThreadId.make("owner");
      const a = yield* openAgentSession(server, "owner");
      yield* a.openDevice;
      yield* a.remove;
      yield* TestClock.adjust("10 seconds");
      expect(server.closedThreads).toEqual([thread]);
      const reconnect = yield* openAgentSession(server, "owner").pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      const whileClosing = reconnect.pollUnsafe();
      yield* Deferred.succeed(finishClose, undefined);
      expect(whileClosing).toBeUndefined();
      const b = yield* Fiber.join(reconnect);
      expect(yield* server.options.caller(b.id).requireDeviceAccess).toBe(thread);
      yield* b.openDevice;
      expect(yield* server.options.device.sessionsForThread(thread)).toHaveLength(1);
      yield* TestClock.adjust("10 seconds");
      expect(server.closedThreads).toEqual([thread]);
    }),
  );

  it.effect("uses each live same-owner caller's own workspace root", () =>
    Effect.gen(function* () {
      const server = yield* fixture;
      const a = yield* openAgentSession(server, "owner", "/first");
      const b = yield* openAgentSession(server, "owner", "/second");
      const thread = ThreadId.make("owner");
      expect(yield* server.options.caller(a.id).workspaceRoot(thread)).toBe("/first");
      expect(yield* server.options.caller(b.id).workspaceRoot(thread)).toBe("/second");
      yield* b.remove;
      expect(yield* server.options.caller(b.id).workspaceRoot(thread)).toBe("/first");
    }),
  );

  it.effect("answers owner DELETE immediately and closes the device at ten seconds", () =>
    Effect.gen(function* () {
      const server = yield* fixture;
      const session = yield* openAgentSession(server, "owner");
      const removing = yield* session.remove.pipe(Effect.timeout("1 millis"), Effect.forkScoped);
      yield* TestClock.adjust("1 millis");
      yield* Fiber.join(removing);
      yield* TestClock.adjust("9998 millis");
      expect(server.closedThreads).toEqual([]);
      yield* TestClock.adjust("1 millis");
      expect(server.closedThreads).toEqual([ThreadId.make("owner")]);
    }),
  );

  it.effect("uses the MCP session id and closes immediately without an owner", () =>
    Effect.gen(function* () {
      const server = yield* fixture;
      const session = yield* openAgentSession(server);
      const thread = ThreadId.make(session.id);
      expect(yield* server.options.caller(session.id).requireDeviceAccess).toBe(thread);
      yield* session.remove;
      expect(server.closedThreads).toEqual([thread]);
    }),
  );

  it.effect("ends reconnect grace on shutdown", () =>
    Effect.gen(function* () {
      const server = yield* fixture;
      const session = yield* openAgentSession(server, "owner");
      yield* session.remove;
      expect(server.closedThreads).toEqual([]);
      yield* Fiber.interrupt(server.owner).pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      expect(server.owner.pollUnsafe()).toBeDefined();
      expect(server.closedThreads).toEqual([ThreadId.make("owner")]);
    }),
  );

  it.effect.each(["%zz", "", "%20", "%20owner", "owner%20", "x".repeat(257), "x%00y", "x%C2%85y"])(
    "rejects an invalid opening owner header (%j)",
    (owner) =>
      Effect.gen(function* () {
        const server = yield* fixture;
        for (const host of [false, true]) {
          const response = yield* initialize(server, owner, undefined, host);
          expect(response.status).toBe(400);
          expect(response.headers.has("mcp-session-id")).toBe(false);
        }
        yield* TestClock.adjust("31 seconds");
        expect(server.owner.pollUnsafe()).toEqual(Exit.void);
        expect(server.closedThreads).toEqual([]);
      }),
  );

  it.effect("uses the T3 state directory for the device environment", () =>
    Effect.gen(function* () {
      const { config, stateDir } = yield* fixture;
      expect(stateDir).toBe(config.stateDir);
    }),
  );

  it.effect("rejects non-host, browser-origin, and stopping requests", () =>
    Effect.gen(function* () {
      const { request, options, connect } = yield* fixture;
      expect((yield* request("/rpc")).status).toBe(401);
      expect(
        (yield* request("/rpc", { headers: { authorization: `Bearer ${options.token}` } })).status,
      ).toBe(401);
      const headers = { authorization: `Bearer ${options.hostToken}` };
      expect(
        (yield* request("/rpc", { headers: { ...headers, origin: "http://device.test" } })).status,
      ).toBe(403);
      const { rpc } = yield* connect;
      expect(yield* rpc.inspect()).toBeDefined();
      yield* Deferred.succeed(options.stopping, undefined);
      expect((yield* request("/rpc", { headers })).status).toBe(503);
    }),
  );

  it.effect(
    "revokes standalone agent access on the next file revision without directory events",
    () =>
      Effect.gen(function* () {
        const { options, openMcpSession, changeSettingsFile } = yield* fixture;
        expect((yield* openMcpSession).status).toBe(200);
        expect((yield* options.device.state).agentAccessEnabled).toBe(true);
        yield* changeSettingsFile('{"enableDeviceSupport":true,"enableAgentDeviceAccess":false}');
        yield* TestClock.adjust("500 millis");
        expect((yield* options.device.state).agentAccessEnabled).toBe(false);
      }),
  );

  it.effect("keeps the settings T3 Code pushed when the file is invalid after it leaves", () =>
    Effect.gen(function* () {
      const { connect, options, openMcpSession, changeSettingsFile } = yield* fixture;
      expect((yield* openMcpSession).status).toBe(200);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { rpc } = yield* connect;
          yield* rpc.applySettings({
            settings: deviceConfigurationFromSettings({
              ...DEFAULT_SERVER_SETTINGS,
              enableDeviceSupport: true,
              enableAgentDeviceAccess: true,
              deviceOnboardingCompleted: true,
            }),
            initial: true,
          });
          expect((yield* options.device.state).onboardingCompleted).toBe(true);
          yield* changeSettingsFile("{invalid");
        }),
      );
      yield* TestClock.adjust("1 second");
      expect((yield* options.device.state).onboardingCompleted).toBe(true);
    }),
  );

  it.effect("takes settings only from T3 Code while it is connected, then from the file", () =>
    Effect.gen(function* () {
      const { connect, options, openMcpSession, changeSettingsFile } = yield* fixture;
      expect((yield* openMcpSession).status).toBe(200);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* connect;
          yield* changeSettingsFile('{"enableDeviceSupport":false}');
          yield* TestClock.adjust("1 second");
          yield* Effect.exit(options.caller(undefined).requireDeviceAccess);
          expect((yield* options.device.state).hostStatus).not.toBe("disabled");
        }),
      );
      yield* options.device.state.pipe(
        Effect.filterOrFail((state) => state.hostStatus === "disabled"),
        Effect.retry({ times: 50, schedule: Schedule.spaced("20 millis") }),
        TestClock.withLive,
      );
    }),
  );

  it.effect("reconciles device state with the first settings T3 Code pushes", () =>
    Effect.gen(function* () {
      const { connect, options } = yield* fixture;
      const { rpc } = yield* connect;
      const disabled = deviceConfigurationFromSettings({
        ...DEFAULT_SERVER_SETTINGS,
        enableDeviceSupport: false,
      });
      yield* rpc.applySettings({ settings: disabled, initial: false });
      expect((yield* options.device.state).hostStatus).not.toBe("disabled");
      yield* rpc.applySettings({ settings: disabled, initial: true });
      expect((yield* options.device.state).hostStatus).toBe("disabled");
    }),
  );

  it.effect.each([false, true])(
    "releases RPC threads and keeps running only with an agent session (%s)",
    (withAgent) =>
      Effect.gen(function* () {
        const { connect, owner, options, config, mcp } = yield* fixture;
        let agentThread: ThreadId | undefined;
        if (withAgent) {
          const headers = {
            authorization: `Bearer ${options.token}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-workspace-root": encodeURIComponent(config.baseDir),
          };
          const post = (message: object, session?: string) =>
            Effect.promise(() =>
              mcp(
                new Request("http://device.test/mcp", {
                  method: "POST",
                  headers:
                    session === undefined
                      ? headers
                      : {
                          ...headers,
                          "mcp-session-id": session,
                          "mcp-protocol-version": "2025-06-18",
                        },
                  body: JSON.stringify({ jsonrpc: "2.0", ...message }),
                }),
              ),
            );
          const result = yield* post({
            id: 0,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
          });
          expect(result.status).toBe(200);
          agentThread = ThreadId.make(result.headers.get("mcp-session-id")!);
          expect((yield* post({ method: "notifications/initialized" }, agentThread)).status).toBe(
            202,
          );
          const opened = yield* post(
            {
              id: 1,
              method: "tools/call",
              params: {
                name: "device_open",
                arguments: { deviceId: deviceIds[2] },
              },
            },
            agentThread,
          );
          expect(opened.status).toBe(200);
          expect(yield* options.device.sessionsForThread(agentThread)).toHaveLength(1);
        }
        const a = ThreadId.make("a");
        const b = ThreadId.make("b");
        const connection = yield* Effect.scoped(
          Effect.gen(function* () {
            const { rpc, connection } = yield* connect;
            yield* rpc.open({
              input: { threadId: a, platform: "android", deviceId: deviceIds[0]! },
              workspaceRoot: config.baseDir,
            });
            yield* rpc.deviceOpen({
              threadId: b,
              workspaceRoot: config.baseDir,
              input: { deviceId: deviceIds[1]! },
            });
            expect(yield* rpc.sessionsForThread({ threadId: a })).toHaveLength(1);
            expect(yield* rpc.sessionsForThread({ threadId: b })).toHaveLength(1);
            if (!withAgent) yield* TestClock.adjust("31 seconds");
            expect(owner.pollUnsafe()).toBeUndefined();
            return connection;
          }),
        );
        expect((yield* Fiber.join(connection)).status).toBe(204);
        if (agentThread === undefined) {
          yield* TestClock.adjust("1 millis");
          expect(owner.pollUnsafe()).toEqual(Exit.void);
        } else {
          expect(owner.pollUnsafe()).toBeUndefined();
          expect(yield* options.device.sessionsForThread(agentThread)).toHaveLength(1);
        }
        expect(yield* options.device.sessionsForThread(a)).toHaveLength(0);
        expect(yield* options.device.sessionsForThread(b)).toHaveLength(0);
      }),
  );

  it.effect("encodes unary RPC results like the local device client", () =>
    Effect.gen(function* () {
      const { local } = yield* fixture;
      const { connect, config, settings } = yield* fixture;
      const { rpc } = yield* connect;
      const sourceSettings = settings.get(config.settingsPath);
      const compare = Effect.fnUntraced(function* <A, E, B, F>(
        name: keyof typeof rpc,
        localCall: Effect.Effect<A, E>,
        remoteCall: Effect.Effect<B, F>,
      ) {
        const contract = DeviceHostRpcs.requests.get(name)!;
        const before = yield* Effect.result(localCall);
        const after = yield* Effect.result(remoteCall);
        expect(after._tag, name).toBe(before._tag);
        if (before._tag === "Failure" && after._tag === "Failure") {
          const encode = Schema.encodeUnknownEffect(contract.errorSchema);
          expect(yield* encode(after.failure), name).toEqual(yield* encode(before.failure));
        } else if (before._tag === "Success" && after._tag === "Success") {
          const encode = Schema.encodeUnknownEffect(contract.successSchema);
          expect(yield* encode(after.success), name).toEqual(yield* encode(before.success));
        }
      });
      const ssh = { kind: "ssh", id: "remote", label: "Remote", target: "device.test" } as const;
      const threadId = ThreadId.make("parity");
      const workspaceRoot = "/workspace";
      const target = { deviceId: deviceIds[0]! };
      const missing = { hostId: "missing", deviceId: target.deviceId };
      const open = { ...target, threadId, platform: "android" } as const;
      const badOpen = { ...open, ...missing };
      const action = { type: "setAppearance", value: "dark", ...missing } as const;
      yield* compare("testHost", local.testHost(ssh), rpc.testHost(ssh));
      yield* compare("easAccount", local.easAccount({}), rpc.easAccount({}));
      yield* compare("simlockIdentity", local.simlockIdentity({}), rpc.simlockIdentity({}));
      yield* compare(
        "configure",
        local.configure({ onboardingCompleted: true }),
        rpc.configure({ onboardingCompleted: true }),
      );
      expect(settings.get(config.settingsPath)).toBe(sourceSettings);
      yield* compare("list", local.list, rpc.list());
      yield* compare("updateTool", local.updateTool("hub"), rpc.updateTool({ tool: "hub" }));
      yield* compare("inspect", local.inspect, rpc.inspect());
      yield* compare("retryHost", local.retryHost("missing"), rpc.retryHost({ hostId: "missing" }));
      yield* compare("retryHost", local.retryHost("local"), rpc.retryHost({ hostId: "local" }));
      yield* compare(
        "open",
        local.open(badOpen, { workspaceRoot }),
        rpc.open({ input: badOpen, workspaceRoot }),
      );
      yield* compare(
        "open",
        local.open(open, { workspaceRoot }),
        rpc.open({ input: open, workspaceRoot }),
      );
      yield* compare(
        "sessionsForThread",
        local.sessionsForThread(threadId),
        rpc.sessionsForThread({ threadId }),
      );
      yield* compare("detail", local.detail(missing), rpc.detail(missing));
      yield* compare("detail", local.detail(target), rpc.detail(target));
      yield* compare("action", local.action(action), rpc.action(action));
      const setAppearance = { ...action, hostId: "local" };
      yield* compare("action", local.action(setAppearance), rpc.action(setAppearance));
      yield* compare("screenshot", local.screenshot(missing), rpc.screenshot(missing));
      yield* compare("screenshot", local.screenshot(target), rpc.screenshot(target));
      yield* compare(
        "hubRoute",
        local.hubRoute("/vendor/serve-emu/api/screenshot", "?device=emulator-5554"),
        rpc.hubRoute({
          hubPath: "/vendor/serve-emu/api/screenshot",
          search: "?device=emulator-5554",
        }),
      );
      const enabled = deviceConfigurationFromSettings({
        ...DEFAULT_SERVER_SETTINGS,
        enableDeviceSupport: true,
        enableAgentDeviceAccess: true,
      });
      const push = { settings: enabled, initial: false };
      yield* compare("applySettings", local.applySettings(push), rpc.applySettings(push));
      yield* compare(
        "deviceList",
        local.device_list(threadId, {}),
        rpc.deviceList({ threadId, input: {} }),
      );
      yield* compare(
        "deviceScreenshot",
        local.device_screenshot(threadId, target),
        rpc.deviceScreenshot({ threadId, input: target }),
      );
      yield* compare(
        "deviceClose",
        local.device_close(threadId, {}),
        rpc.deviceClose({ threadId, input: {} }),
      );
      yield* compare(
        "deviceScreenshot",
        local.device_screenshot(threadId, target),
        rpc.deviceScreenshot({ threadId, input: target }),
      );
      yield* compare(
        "deviceOpen",
        local.device_open(threadId, workspaceRoot, missing),
        rpc.deviceOpen({ threadId, workspaceRoot, input: missing }),
      );
      yield* compare(
        "deviceOpen",
        local.device_open(threadId, workspaceRoot, target),
        rpc.deviceOpen({ threadId, workspaceRoot, input: target }),
      );
      yield* compare("close", local.close({ threadId }), rpc.close({ threadId }));
      const shutdown = { ...target, platform: "android" } as const;
      const badShutdown = { ...shutdown, ...missing };
      yield* compare("shutdown", local.shutdown(badShutdown), rpc.shutdown(badShutdown));
      yield* compare("shutdown", local.shutdown(shutdown), rpc.shutdown(shutdown));
    }),
  );

  it.effect(
    "streams ordered state, preserves PNG bytes, and stores pushed settings without reconfiguring",
    () =>
      Effect.gen(function* () {
        const { connect, local, config, settings, options } = yield* fixture;
        const { rpc } = yield* connect;
        const state = yield* Queue.unbounded<Effect.Success<typeof local.inspect>>();
        const direct = yield* Queue.unbounded<Effect.Success<typeof local.inspect>>();
        yield* local.stateStream.pipe(
          Stream.runForEach((value) => Queue.offer(direct, value)),
          Effect.forkScoped,
        );
        yield* rpc.state().pipe(
          Stream.runForEach((value) => Queue.offer(state, value)),
          Effect.forkScoped,
        );
        const encode = Schema.encodeEffect(DeviceServiceState);
        expect(yield* encode(yield* Queue.take(state))).toEqual(
          yield* encode(yield* Queue.take(direct)),
        );
        const shot = yield* rpc.screenshot({ deviceId: deviceIds[0]! });
        expect(shot).toEqual(yield* local.screenshot({ deviceId: deviceIds[0]! }));
        expect(shot.png).toEqual(png);
        const path = config.settingsPath;
        const sourceSettings = settings.get(path);
        yield* rpc.applySettings({
          settings: deviceConfigurationFromSettings({
            ...DEFAULT_SERVER_SETTINGS,
            enableDeviceSupport: false,
          }),
          initial: false,
        });
        expect((yield* options.device.state).hostStatus).not.toBe("disabled");
        expect(yield* Effect.flip(rpc.screenshot({ deviceId: deviceIds[0]! }))).toMatchObject({
          message: expect.stringContaining("Device support is off"),
        });
        yield* rpc.configure({ enabled: false });
        expect((yield* options.device.state).hostStatus).toBe("disabled");
        const [remoteChanges, localChanges] = yield* Effect.forEach([state, direct], (queue) =>
          Stream.fromQueue(queue).pipe(
            Stream.takeUntil((state) => state.hostStatus === "disabled"),
            Stream.mapEffect((value) => encode(value)),
            Stream.runCollect,
          ),
        );
        expect(remoteChanges).toEqual(localChanges);
        expect(settings.get(path)).toBe(sourceSettings);
        expect(
          Exit.isFailure(yield* Effect.exit(rpc.screenshot({ deviceId: deviceIds[0]! }))),
        ).toBe(true);
      }),
  );
});
