import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { deviceConfigurationFromSettings } from "@dotfiles/device/DeviceEnvironment";
import * as DeviceService from "@dotfiles/device/DeviceService";
import * as DeviceSchema from "@dotfiles/device/schemas";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError } from "@t3tools/contracts/settings";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as NetAddress from "effect/net/NetAddress";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { expect } from "@effect/vitest";
import {
  DeviceListTool,
  DeviceOpenTool,
  DeviceScreenshotTool,
  DeviceCloseTool,
} from "@dotfiles/device/tools";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import type { DeviceSettingsPush } from "@dotfiles/device/DeviceServer";
import { deviceServerBuild } from "./deviceServerBuild.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as DeviceClient from "./DeviceClient.ts";
import {
  DeviceServerError,
  DeviceServerProcess,
  DeviceServerSocket,
} from "./DeviceClientRemote.ts";
import { DeviceHostRpcs, DeviceHubRoute, handlers } from "./DeviceHostRpcs.ts";

const threadId = ThreadId.make("thread");
const hostId = "local";
const deviceId = "simulator";
const host = {
  id: hostId,
  label: "Local",
  kind: "local",
  platforms: [],
  hubInstalled: true,
  agentDeviceInstalled: true,
} as const;
const device = {
  hostId,
  id: deviceId,
  platform: "ios",
  name: "Simulator",
  version: "1",
  booted: true,
  physical: false,
} as const;
const target = { hostId, deviceId, platform: device.platform };
const session = { threadId, ...target, openedAt: "2026-01-01T00:00:00Z" };
export const state = {
  hostStatus: "ready",
  hostStatuses: {},
  hosts: [host],
  devices: [device],
  sessions: [session],
  agentAccessEnabled: true,
  onboardingCompleted: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
} as const satisfies DeviceSchema.DeviceServiceState;
const operationError = new DeviceSchema.DeviceOperationError({
  operation: "test",
  reason: "request_failed",
  cause: undefined,
});

export const fixture = Effect.fn("DeviceClientRemoteTest.fixture")(function* (
  options: {
    readonly failSettings?: boolean;
    readonly stale?: "version" | "hostToken";
    readonly spawnKeepsStale?: boolean;
    readonly failDevice?: boolean;
    readonly holdConfigure?: boolean;
    readonly loopback?: boolean;
  } = {},
) {
  const events: string[] = [];
  const changes = yield* PubSub.unbounded<DeviceSchema.DeviceServiceState>();
  const listStarted = yield* Deferred.make<void>();
  const listPaused = yield* Ref.make(false);
  const configureCalled = yield* Ref.make(false);
  const configureEntered = yield* Deferred.make<void>();
  const configureRelease = yield* Deferred.make<void>();
  if (!options.holdConfigure) yield* Deferred.succeed(configureRelease, undefined);
  const applied = yield* Queue.unbounded<DeviceSettingsPush>();
  const activity = yield* Queue.unbounded<ReadonlyArray<DeviceClient.ThreadActivity>>();
  const settings = Context.get(
    yield* Layer.build(ServerSettingsService.layerTest()),
    ServerSettingsService,
  );
  const settingsChanges = yield* PubSub.unbounded<Effect.Success<typeof settings.getSettings>>();
  const settingsLayer = Layer.succeed(ServerSettingsService, {
    ...settings,
    updateSettings: Effect.fn("ServerSettingsService.updateSettings")(
      (patch: Parameters<typeof settings.updateSettings>[0]) =>
        options.failSettings
          ? Effect.fail(
              new ServerSettingsError({ operation: "write-file", settingsPath: "settings.json" }),
            )
          : settings
              .updateSettings(patch)
              .pipe(Effect.tap((next) => PubSub.publish(settingsChanges, next))),
    ),
    subscribeChanges: Effect.map(PubSub.subscribe(settingsChanges), Stream.fromSubscription),
  });
  const detail = { hostId, deviceId, settings: {}, foregroundApp: null, readAt: session.openedAt };
  const result = <A>(value: A) =>
    options.failDevice ? Effect.fail(operationError) : Effect.succeed(value);
  const localLayer = DeviceClient.layerLocal.pipe(
    Layer.provide(
      Layer.mock(DeviceService.DeviceService)({
        state: Effect.succeed(state),
        subscribe: PubSub.subscribe(changes),
        configure: () =>
          Ref.set(configureCalled, true).pipe(
            Effect.andThen(Deferred.succeed(configureEntered, undefined)),
            Effect.andThen(Deferred.await(configureRelease)),
            Effect.andThen(result(state)),
          ),
        testHost: () => result({ ...host, kind: "ssh" as const }),
        easAccount: () =>
          options.failDevice
            ? Effect.fail(new DeviceSchema.DeviceEasAccountError({ reason: "No account" }))
            : Effect.succeed({ signedInAs: "account", credentialSource: "settings", apps: [] }),
        simlockIdentity: () =>
          options.failDevice
            ? Effect.fail(new DeviceSchema.DeviceSimlockIdentityError({ reason: "No identity" }))
            : Effect.succeed({
                signedInAs: "account",
                tokenSource: "settings",
                gatewayUrl: "https://gateway.example",
              }),
        list: Ref.get(listPaused).pipe(
          Effect.flatMap((paused) =>
            paused
              ? Deferred.succeed(listStarted, undefined).pipe(Effect.andThen(Effect.never))
              : result(state),
          ),
        ),
        updateTool: () => result(state),
        inspect: Effect.succeed(state),
        retryHost: () => result(state),
        open: () => result(session),
        close: () => result<void>(undefined),
        shutdown: () => result<void>(undefined),
        detail: () => result(detail),
        action: () => result(detail),
        screenshot: () => result({ device, png: Uint8Array.of(1, 2, 3) }),
        sessionsForThread: () => Effect.succeed([session]),
        currentReadiness: () => Effect.succeed(null),
        locateDevice: () => Effect.succeedSome(device),
        locateSession: () => Effect.succeedSome(session),
        agentReadinessIfSupported: () =>
          Effect.succeed({
            hostId,
            nodePath: "node",
            hub: { origin: "http://hub.example" },
            devices: {
              list: Effect.die("Unexpected device operation"),
              boot: () => Effect.die("Unexpected device operation"),
              attach: () => Effect.die("Unexpected device operation"),
              shutdown: () => Effect.die("Unexpected device operation"),
              screenshot: () => Effect.die("Unexpected device operation"),
            },
            run: () => Effect.die("Unexpected device operation"),
            helpers: { serveSimAxSettings: null, serveSimCli: null },
            agentDevice: null,
          }),
        agentClaims: () => Effect.succeed([]),
        agentTarget: () => result({ agentDeviceId: deviceId, session: "session", args: [] }),
        agentLauncher: () => Effect.succeedSome("/work/agent-device"),
      }),
    ),
  );
  const local = Context.get(yield* Layer.build(localLayer), DeviceClient.DeviceClient);
  const rpcHandlers = handlers.pipe(
    Layer.provide(
      Layer.succeed(DeviceClient.DeviceClient, {
        ...local,
        applySettings: Effect.fn("DeviceClient.DeviceClient.applySettings")(function* (next) {
          yield* local.applySettings(next);
          yield* Queue.offer(applied, next);
        }),
        threadActivity: Effect.fn("DeviceClient.DeviceClient.threadActivity")(function* (threads) {
          yield* local.threadActivity(threads);
          yield* Queue.offer(activity, threads);
        }),
      }),
    ),
  );
  const sockets = yield* Queue.unbounded<Socket.Socket>();
  const connected = yield* Ref.make(Effect.void);
  const memorySocket: typeof DeviceServerSocket.Service = (url, options) =>
    Layer.effect(
      Socket.Socket,
      Effect.gen(function* () {
        if (
          url !== "ws://127.0.0.1:12345/rpc" ||
          options?.headers?.authorization !== "Bearer host-token"
        ) {
          return yield* Effect.die("The RPC client used an unexpected path or token");
        }
        const incoming = yield* Queue.unbounded<Uint8Array, Socket.SocketError>();
        const outgoing = yield* Queue.unbounded<Uint8Array, Socket.SocketError>();
        const failure = new Socket.SocketError({
          reason: new Socket.SocketCloseError({ code: 1001 }),
        });
        const close = Effect.all([Queue.fail(incoming, failure), Queue.fail(outgoing, failure)], {
          discard: true,
        });
        const encoder = new TextEncoder();
        const makeSocket = (read: typeof incoming, write: typeof outgoing): Socket.Socket => ({
          [Socket.TypeId]: Socket.TypeId,
          reader: Effect.succeed({ pull: Queue.takeAll(read), upgrade: () => Effect.void }),
          writer: Effect.succeed({
            write: (chunk) =>
              typeof chunk === "string"
                ? Queue.offer(write, encoder.encode(chunk)).pipe(Effect.asVoid)
                : chunk instanceof Uint8Array
                  ? Queue.offer(write, chunk).pipe(Effect.asVoid)
                  : close,
            writeAll: (chunks) =>
              Queue.offerAll(
                write,
                chunks.map((chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk)),
              ).pipe(Effect.asVoid),
          }),
        });
        yield* Ref.set(connected, Queue.fail(incoming, failure).pipe(Effect.asVoid));
        yield* Queue.offer(sockets, makeSocket(outgoing, incoming));
        return makeSocket(incoming, outgoing);
      }),
    );
  let port = 12345;
  if (options.loopback) {
    const http = yield* Layer.build(
      HttpRouter.serve(
        RpcServer.layerHttp({ group: DeviceHostRpcs, path: "/rpc" }).pipe(
          Layer.provide(rpcHandlers),
          Layer.provide(RpcSerialization.layerJson),
        ),
        { disableListenLog: true },
      ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
    );
    port = Number(
      new URL(HttpServer.formatAddress(Context.get(http, HttpServer.HttpServer).address)).port,
    );
  } else {
    yield* Layer.build(
      RpcServer.layer(DeviceHostRpcs).pipe(
        Layer.provide(rpcHandlers),
        Layer.provide(RpcServer.layerProtocolSocketServer),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(
          Layer.succeed(SocketServer.SocketServer, {
            address: NetAddress.unixPathAddress("/rpc"),
            run: Effect.fn("SocketServer.run")(
              <R, E, A>(handle: (socket: Socket.Socket) => Effect.Effect<A, E, R>) =>
                Effect.forever(
                  Queue.take(sockets).pipe(
                    Effect.flatMap((socket) => Effect.forkChild(handle(socket))),
                  ),
                ),
            ),
          }),
        ),
      ),
    );
  }
  const endpoint = {
    port,
    token: "mcp-token",
    hostToken: "host-token",
    pid: 42,
    version: deviceServerBuild,
  };
  const visibleEndpoint = yield* Ref.make(
    options.stale === "version"
      ? { ...endpoint, version: "old" }
      : options.stale === "hostToken"
        ? { port, token: endpoint.token, pid: endpoint.pid, version: endpoint.version }
        : undefined,
  );
  const remote = Context.get(
    yield* Layer.build(
      DeviceClient.layerRemote.pipe(
        Layer.provide(
          Layer.mergeAll(
            settingsLayer,
            Layer.succeed(
              DeviceServerSocket,
              options.loopback ? yield* DeviceServerSocket : memorySocket,
            ),
            ServerConfig.layerTest("/work", "/base").pipe(
              Layer.provide(FileSystem.layerNoop({ makeDirectory: () => Effect.void })),
            ),
            Layer.succeed(DeviceServerProcess, {
              probe: Effect.fn("DeviceServerProcess.probe")(() =>
                Ref.get(visibleEndpoint).pipe(
                  Effect.filterOrFail(
                    (entry) => entry !== undefined,
                    () => new DeviceServerError({ message: "No endpoint" }),
                  ),
                ),
              ),
              spawn: Effect.sync(() => events.push("spawn")).pipe(
                Effect.andThen(
                  options.spawnKeepsStale ? Effect.void : Ref.set(visibleEndpoint, endpoint),
                ),
              ),
              terminate: Effect.fn("DeviceServerProcess.terminate")((pid: number) =>
                Effect.sync(() => {
                  events.push(`terminate ${pid}`);
                }),
              ),
            }),
          ),
        ),
      ),
    ),
    DeviceClient.DeviceClient,
  );
  return {
    listStarted,
    listPaused,
    disconnect: Ref.set(visibleEndpoint, undefined).pipe(
      Effect.andThen(Ref.get(connected)),
      Effect.flatten,
    ),
    remote,
    local,
    events,
    changes,
    configureCalled,
    configureEntered,
    configureRelease,
    applied,
    activity,
    settingsChanges,
    settings,
  };
});

export const checkParity = Effect.fn("DeviceClientRemoteTest.checkParity")(function* (
  loopback: boolean,
) {
  const compare = Effect.fn("DeviceClientRemoteTest.compare")(function* <A, E>(
    compareCall: (client: DeviceClient.DeviceClient["Service"]) => Effect.Effect<A, E>,
    success: (value: A) => Effect.Effect<unknown, Schema.SchemaError>,
    failure: (value: E) => Effect.Effect<unknown, Schema.SchemaError>,
  ) {
    for (const clients of fixtures) {
      const encode = Effect.fn("DeviceClientRemoteTest.encode")(
        (client: DeviceClient.DeviceClient["Service"]) =>
          compareCall(client).pipe(
            Effect.result,
            Effect.flatMap(Result.match({ onSuccess: success, onFailure: failure })),
          ),
      );
      expect(yield* encode(clients.remote)).toEqual(yield* encode(clients.local));
    }
  });
  const fixtures = [yield* fixture({ loopback }), yield* fixture({ loopback, failDevice: true })];
  const encodeState = Schema.encodeEffect(DeviceSchema.DeviceServiceState);
  const encodeError = Schema.encodeEffect(DeviceSchema.DeviceError);
  const encodeVoid = Schema.encodeEffect(Schema.Void);
  const encodeDetail = Schema.encodeEffect(DeviceSchema.DeviceDetail);
  yield* compare(
    (client) => client.testHost({ id: "ssh", kind: "ssh", label: "SSH", target: "user@host" }),
    Schema.encodeEffect(DeviceSchema.DeviceHostSummary),
    encodeError,
  );
  yield* compare(
    (client) => client.easAccount({}),
    Schema.encodeEffect(DeviceSchema.DeviceEasAccount),
    Schema.encodeEffect(DeviceSchema.DeviceEasAccountError),
  );
  yield* compare(
    (client) => client.simlockIdentity({}),
    Schema.encodeEffect(DeviceSchema.DeviceSimlockIdentity),
    Schema.encodeEffect(DeviceSchema.DeviceSimlockIdentityError),
  );
  yield* compare(
    (client) =>
      client.configure({ enabled: true, agentAccessEnabled: true, onboardingCompleted: true }),
    encodeState,
    encodeError,
  );
  yield* compare((client) => client.list, encodeState, encodeError);
  yield* compare((client) => client.updateTool("hub"), encodeState, encodeError);
  yield* compare((client) => client.inspect, encodeState, encodeError);
  yield* compare((client) => client.retryHost(hostId), encodeState, encodeError);
  yield* compare(
    (client) => client.open({ ...target, threadId }, { workspaceRoot: "/work" }),
    Schema.encodeEffect(DeviceSchema.DeviceSession),
    encodeError,
  );
  yield* compare((client) => client.close({ threadId }), encodeVoid, encodeError);
  yield* compare((client) => client.shutdown(target), encodeVoid, encodeError);
  yield* compare((client) => client.detail(target), encodeDetail, encodeError);
  yield* compare(
    (client) => client.action({ ...target, type: "setAppearance", value: "dark" }),
    encodeDetail,
    encodeError,
  );
  yield* compare(
    (client) => client.screenshot(target),
    Schema.encodeEffect(
      Schema.Struct({ device: DeviceSchema.DeviceSummary, png: Schema.Uint8ArrayFromBase64 }),
    ),
    encodeError,
  );
  yield* compare(
    (client) => client.sessionsForThread(threadId),
    Schema.encodeEffect(Schema.Array(DeviceSchema.DeviceSession)),
    encodeError,
  );
  yield* compare(
    (client) =>
      client.stateStream.pipe(
        Stream.filter((value) => value.hostStatus === "ready"),
        Stream.runHead,
      ),
    Schema.encodeEffect(Schema.Option(DeviceSchema.DeviceServiceState)),
    encodeError,
  );
  yield* compare(
    (client) => client.hubRoute("/", ""),
    Schema.encodeEffect(DeviceHubRoute),
    encodeError,
  );
  yield* compare(
    (client) =>
      client.applySettings({
        settings: deviceConfigurationFromSettings(DEFAULT_SERVER_SETTINGS),
        initial: false,
      }),
    encodeVoid,
    encodeError,
  );
  yield* compare(
    (client) => client.device_list(threadId, {}),
    Schema.encodeEffect(DeviceListTool.successSchema),
    Schema.encodeEffect(DeviceListTool.failureSchema),
  );
  yield* compare(
    (client) => client.device_open(threadId, "/work", { deviceId }),
    Schema.encodeEffect(DeviceOpenTool.successSchema),
    Schema.encodeEffect(DeviceOpenTool.failureSchema),
  );
  yield* compare(
    (client) => client.device_screenshot(threadId, { deviceId }),
    Schema.encodeEffect(DeviceScreenshotTool.successSchema),
    Schema.encodeEffect(DeviceScreenshotTool.failureSchema),
  );
  yield* compare(
    (client) => client.device_close(threadId, { deviceId }),
    Schema.encodeEffect(DeviceCloseTool.successSchema),
    Schema.encodeEffect(DeviceCloseTool.failureSchema),
  );
});
