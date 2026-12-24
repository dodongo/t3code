// oxlint-disable effecttsgo/node-builtin-import -- Detached children inherit append-only file descriptors.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as Schema from "effect/Schema";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import {
  DeviceEasAccountError,
  DeviceOperationError,
  DeviceSimlockIdentityError,
  DeviceToolUnavailableError,
  type DeviceServiceState,
} from "@dotfiles/device/schemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import { deviceConfigurationFromSettings } from "@dotfiles/device/DeviceEnvironment";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DeviceClient } from "./DeviceClient.ts";
import type { DeviceSettingsPush } from "@dotfiles/device/DeviceServer";
import {
  deviceEndpointPath,
  readDeviceEndpoint,
  type DeviceEndpoint,
} from "@dotfiles/device/deviceEndpoint";
import type { DeviceHostRpcs } from "./DeviceHostRpcs.ts";
import { deviceServerBuild } from "./deviceServerBuild.ts";

export class DeviceServerError extends Schema.TaggedError<
  DeviceServerError,
  { readonly brand: unique symbol }
>()("DeviceServerError", { message: Schema.String, cause: Schema.optional(Schema.Defect()) }) {}

export class DeviceServerProcess extends Context.Service<
  DeviceServerProcess,
  {
    readonly probe: (path: string) => Effect.Effect<DeviceEndpoint, DeviceServerError>;
    readonly spawn: Effect.Effect<void, DeviceServerError>;
    readonly terminate: (pid: number) => Effect.Effect<void, DeviceServerError>;
  }
>()("t3/device/DeviceClientRemote/DeviceServerProcess") {}

export const layerDeviceServerProcess = Layer.effect(
  DeviceServerProcess,
  Effect.gen(function* () {
    const { baseDir, stateDir } = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(stateDir, "device");
    return {
      probe: Effect.fn("DeviceServerProcess.probe")((file: string) =>
        readDeviceEndpoint(file).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.mapError(
            (cause) =>
              new DeviceServerError({ message: "Could not probe the device endpoint.", cause }),
          ),
        ),
      ),
      spawn: Effect.gen(function* () {
        const entry = process.argv[1];
        const script = (yield* HostProcess.IsExecutable)
          ? []
          : entry === undefined
            ? undefined
            : [...process.execArgv, entry];
        if (script === undefined)
          return yield* new DeviceServerError({ message: "T3 Code entry point is missing." });
        const stateDirectory = stateDir === path.join(baseDir, "dev") ? ["--dev-state-dir"] : [];
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* Effect.callback<void, DeviceServerError>((resume) => {
          try {
            const fd = NodeFS.openSync(path.join(directory, "server.log"), "a", 0o600);
            try {
              const child = NodeChildProcess.spawn(
                process.execPath,
                [...script, "device", "serve", "--base-dir", baseDir, ...stateDirectory],
                {
                  detached: true,
                  stdio: ["ignore", fd, fd],
                },
              );
              child.once("error", (cause) =>
                resume(
                  Effect.fail(
                    new DeviceServerError({ message: "Could not spawn the device server.", cause }),
                  ),
                ),
              );
              child.once("spawn", () => {
                child.unref();
                resume(Effect.void);
              });
            } finally {
              NodeFS.closeSync(fd);
            }
          } catch (cause) {
            resume(
              Effect.fail(
                new DeviceServerError({ message: "Could not start the device server.", cause }),
              ),
            );
          }
        });
      }).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceServerError({ message: "Could not start the device server.", cause }),
        ),
      ),
      terminate: Effect.fn("DeviceServerProcess.terminate")(function* (pid: number) {
        const signal = (value: "SIGTERM" | 0) =>
          Effect.try({
            try: () => process.kill(pid, value),
            catch: (cause) =>
              new DeviceServerError({ message: `Could not signal device server ${pid}.`, cause }),
          });
        yield* signal("SIGTERM").pipe(
          Effect.andThen(signal(0).pipe(Effect.repeat(Schedule.spaced("100 millis")))),
          Effect.catchIf(
            ({ cause }) => cause instanceof Error && "code" in cause && cause.code === "ESRCH",
            () => Effect.void,
          ),
          Effect.timeout("15 seconds"),
          Effect.mapError(
            (cause) =>
              new DeviceServerError({ message: `Could not stop device server ${pid}.`, cause }),
          ),
        );
      }),
    };
  }),
);

export const DeviceServerSocket = Context.Reference<typeof NodeSocket.layerWebSocket>(
  "t3/device/DeviceClientRemote/DeviceServerSocket",
  { defaultValue: () => NodeSocket.layerWebSocket },
);

type Client = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof DeviceHostRpcs>,
  RpcClientError.RpcClientError
>;
type Connection = { readonly rpc: Client; readonly disconnected: Deferred.Deferred<void> };

const unavailable = "Could not reach the T3 device server.";

export const makeRemote = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const server = yield* DeviceServerProcess;
  const socket = yield* DeviceServerSocket;
  const { stateDir } = yield* ServerConfig;
  const endpointPath = yield* deviceEndpointPath(stateDir);
  const client = yield* Ref.make({
    ready: yield* Deferred.make<Connection>(),
    reconnecting: false,
  });
  const state = yield* Ref.make<DeviceServiceState>({
    supportsHostRetry: true,
    supportsToolUpdate: false,
    supportsToolInspection: true,
    supportsEasHosts: true,
    supportsSimlockHosts: true,
    hosts: [],
    hostStatus: "failed",
    hostStatusDetail: "Waiting for the T3 device server.",
    hostStatuses: {},
    devices: [],
    sessions: [],
    onboardingCompleted: false,
    agentAccessEnabled: false,
    hubBasePath: "/api/device-hub",
    revision: 0,
  });
  const changes = yield* PubSub.unbounded<DeviceServiceState>();
  const activity = new Map<ThreadId, { readonly title: string } | null>();
  const published = yield* Deferred.make<void>();
  const publish = (next: DeviceServiceState) =>
    Ref.set(state, next).pipe(
      Effect.andThen(PubSub.publish(changes, next)),
      Effect.andThen(Deferred.succeed(published, undefined)),
    );
  const probe = server.probe(endpointPath);
  const compatible = (
    endpoint: DeviceEndpoint,
  ): endpoint is DeviceEndpoint & { readonly hostToken: string } =>
    endpoint.version === deviceServerBuild && endpoint.hostToken !== undefined;
  const connect = Effect.gen(function* () {
    const endpoint = yield* Effect.option(probe);
    if (endpoint._tag === "Some" && !compatible(endpoint.value))
      yield* server.terminate(endpoint.value.pid);
    const ready =
      endpoint._tag === "Some" && compatible(endpoint.value)
        ? endpoint.value
        : yield* server.spawn.pipe(
            Effect.andThen(
              probe.pipe(
                Effect.filterOrFail(
                  compatible,
                  () =>
                    new DeviceServerError({
                      message: "A device server from another build still runs.",
                    }),
                ),
                Effect.retry(Schedule.spaced("100 millis")),
                Effect.timeout("15 seconds"),
              ),
            ),
          );
    const group = yield* Effect.promise(() => import("./DeviceHostRpcs.ts"));
    const disconnected = yield* Deferred.make<void>();
    const onDisconnect = Deferred.succeed(disconnected, undefined).pipe(Effect.asVoid);
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket({ retryPolicy: Schedule.recurs(0) }).pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(
          Layer.succeed(RpcClient.ConnectionHooks, { onConnect: Effect.void, onDisconnect }),
        ),
        Layer.provide(
          socket(`ws://127.0.0.1:${ready.port}/rpc`, {
            headers: { authorization: `Bearer ${ready.hostToken}` },
          }),
        ),
      ),
    );
    const rpc = yield* RpcClient.make(group.DeviceHostRpcs).pipe(Effect.provide(protocol));
    yield* rpc.applySettings({
      settings: deviceConfigurationFromSettings(yield* settings.getSettings),
      initial: true,
    });
    yield* rpc.threadActivity({
      threads: [...activity].map(([threadId, holder]) => ({ threadId, holder })),
    });
    const { ready: connection } = yield* Ref.get(client);
    yield* rpc.state().pipe(
      Stream.runForEach((next) =>
        Deferred.succeed(connection, { rpc, disconnected }).pipe(Effect.andThen(publish(next))),
      ),
      Effect.ensuring(onDisconnect),
    );
    return yield* new DeviceServerError({ message: "The device state stream ended." });
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        const { ready: connection } = yield* Ref.get(client);
        if (yield* Deferred.isDone(connection)) {
          yield* Ref.set(client, { ready: yield* Deferred.make<Connection>(), reconnecting: true });
        }
      }),
    ),
    Effect.scoped,
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(state);
        yield* publish({
          ...previous,
          hostStatus: "failed",
          hostStatusDetail: Cause.pretty(cause),
        });
        yield* Effect.logWarning("Lost the T3 device server connection", cause);
      }),
    ),
  );
  yield* connect.pipe(Effect.repeat(Schedule.spaced("250 millis")), Effect.forkScoped);
  const request = <A, E, F>(
    send: (rpc: Client) => Effect.Effect<A, E | RpcClientError.RpcClientError>,
    failure: (cause: unknown) => F,
    waitForReconnect = false,
  ) =>
    Ref.get(client).pipe(
      Effect.flatMap(({ ready, reconnecting }) =>
        Effect.gen(function* () {
          if (reconnecting && !waitForReconnect && !(yield* Deferred.isDone(ready))) {
            return yield* new DeviceServerError({ message: "The device server is reconnecting." });
          }
          return yield* Deferred.await(ready).pipe(Effect.timeout("15 seconds"));
        }),
      ),
      Effect.mapError(failure),
      Effect.flatMap(({ rpc, disconnected }) =>
        send(rpc).pipe(
          Effect.catchIf(Schema.is(RpcClientError.RpcClientError), (cause) =>
            Effect.fail(failure(cause)),
          ),
          Effect.raceFirst(
            Deferred.await(disconnected).pipe(
              Effect.andThen(
                Effect.failSync(() =>
                  failure(new DeviceServerError({ message: "The device server disconnected." })),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  const operation = (name: string) => (cause: unknown) =>
    new DeviceOperationError({ operation: name, reason: "request_failed", cause });
  const tool = (cause: unknown) => new DeviceToolUnavailableError({ reason: unavailable, cause });
  const requestTool = <A>(
    send: (rpc: Client) => Effect.Effect<A, Effect.Error<ReturnType<Client["deviceList"]>>>,
  ) =>
    request(send, tool).pipe(
      Effect.catchTags({ OrchestratorMcpFailure: (cause) => Effect.fail(tool(cause)) }),
    );
  const applySettings = (next: DeviceSettingsPush) =>
    request((rpc) => rpc.applySettings(next), operation("applySettings"), true).pipe(
      Effect.ignore({ log: true }),
    );
  const settingsLock = yield* Semaphore.make(1);
  const settingsChanges = yield* settings.subscribeChanges;
  yield* settingsChanges.pipe(
    Stream.runForEach((next) =>
      settingsLock.withPermit(
        applySettings({ settings: deviceConfigurationFromSettings(next), initial: false }),
      ),
    ),
    Effect.forkScoped,
  );
  return {
    configure: Effect.fn("DeviceClient.configure")(function* (
      input: Parameters<DeviceClient["Service"]["configure"]>[0],
    ) {
      yield* settings.getSettings.pipe(
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({ operation: "settings", reason: "settings_failed", cause }),
        ),
      );
      yield* settings
        .updateSettings({
          ...(input.enabled === undefined ? {} : { enableDeviceSupport: input.enabled }),
          ...(input.agentAccessEnabled === undefined
            ? {}
            : { enableAgentDeviceAccess: input.agentAccessEnabled }),
          ...(input.onboardingCompleted === undefined
            ? {}
            : { deviceOnboardingCompleted: input.onboardingCompleted }),
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new DeviceOperationError({
                operation: "configure",
                reason: "settings_failed",
                cause,
              }),
          ),
        );
      return yield* request((rpc) => rpc.configure(input), operation("configure"));
    }, settingsLock.withPermit),
    testHost: (input) => request((rpc) => rpc.testHost(input), operation("testHost")),
    easAccount: (input) =>
      request(
        (rpc) => rpc.easAccount(input),
        () => new DeviceEasAccountError({ reason: unavailable }),
      ),
    simlockIdentity: (input) =>
      request(
        (rpc) => rpc.simlockIdentity(input),
        () => new DeviceSimlockIdentityError({ reason: unavailable }),
      ),
    list: request((rpc) => rpc.list(), operation("list")),
    updateTool: (tool) => request((rpc) => rpc.updateTool({ tool }), operation("updateTool")),
    inspect: request((rpc) => rpc.inspect(), operation("inspect")).pipe(
      Effect.catch(() => Ref.get(state)),
    ),
    retryHost: (hostId) => request((rpc) => rpc.retryHost({ hostId }), operation("retryHost")),
    open: (input, options) =>
      request(
        (rpc) => rpc.open({ input, workspaceRoot: options?.workspaceRoot }),
        operation("open"),
      ),
    close: (input) => request((rpc) => rpc.close(input), operation("close")),
    shutdown: (input) => request((rpc) => rpc.shutdown(input), operation("shutdown")),
    detail: (input) => request((rpc) => rpc.detail(input), operation("detail")),
    action: (input) => request((rpc) => rpc.action(input), operation("action")),
    screenshot: (input) => request((rpc) => rpc.screenshot(input), operation("screenshot")),
    sessionsForThread: (threadId) =>
      request((rpc) => rpc.sessionsForThread({ threadId }), operation("sessionsForThread")).pipe(
        Effect.orElseSucceed(() => []),
      ),
    stateStream: Stream.unwrap(
      Effect.gen(function* () {
        yield* Deferred.await(published);
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.succeed(yield* Ref.get(state)),
          Stream.fromSubscription(subscription),
        );
      }),
    ).pipe(Stream.scoped),
    hubRoute: (hubPath, search) =>
      request((rpc) => rpc.hubRoute({ hubPath, search }), operation("hubRoute")).pipe(
        Effect.orElseSucceed(() => ({ _tag: "NotRunning" as const })),
      ),
    applySettings,
    threadActivity: (threads) =>
      Effect.sync(() => {
        for (const { threadId, holder } of threads) activity.set(threadId, holder);
      }).pipe(
        Effect.andThen(
          request((rpc) => rpc.threadActivity({ threads }), operation("threadActivity"), true),
        ),
        Effect.ignore({ log: true }),
      ),
    device_list: (threadId, input) =>
      requestTool((rpc) => rpc.deviceList({ threadId, input })).pipe(
        Effect.map((result) => ({ ...result, open: [...result.open] })),
      ),
    device_open: (threadId, workspaceRoot, input) =>
      requestTool((rpc) => rpc.deviceOpen({ threadId, workspaceRoot, input })).pipe(
        Effect.map((result) => ({
          ...result,
          agentDevice: { ...result.agentDevice, targetArgs: [...result.agentDevice.targetArgs] },
        })),
      ),
    device_screenshot: (threadId, input) =>
      requestTool((rpc) => rpc.deviceScreenshot({ threadId, input })),
    device_close: (threadId, input) => requestTool((rpc) => rpc.deviceClose({ threadId, input })),
  } satisfies DeviceClient["Service"];
});
