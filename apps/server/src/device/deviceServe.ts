import type { DeviceCaller } from "@dotfiles/device/DeviceCaller";
import { DeviceToolUnavailableError, ThreadId } from "@t3tools/contracts";
import { McpSchema } from "effect/ai";
import * as Stream from "effect/Stream";
import { DeviceService } from "@dotfiles/device/DeviceService";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { type DeviceEndpoint, deviceEndpointPath, readDeviceEndpoint } from "./deviceEndpoint.ts";
import { ServerConfig } from "../config.ts";
import { DeviceConfiguration } from "@dotfiles/device/DeviceEnvironment";
import { holdServerOwnershipLock } from "../serverOwnership.ts";

import { deviceAccessOff, deviceAccessWithoutProject } from "./deviceAccess.ts";
export { devices } from "./standaloneMcp.ts";
import { StandaloneConfiguration, standaloneConfigurationLayer } from "./standaloneMcp.ts";

const idleGraceMillis = 30_000;
const leaseAttachTimeout = "10 seconds";
const decodeConfiguration = Schema.decodeUnknownEffect(DeviceConfiguration);
const encodeEndpoint = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class DeviceServerNotReadyError extends Schema.TaggedError<DeviceServerNotReadyError>()(
  "DeviceServerNotReadyError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Another T3 device server held the lock for 15 seconds without answering";
  }
}

export interface DeviceTransportOptions {
  readonly version: string;
  readonly device: DeviceService["Service"];
  readonly configure: (
    payload: unknown,
  ) => Effect.Effect<McpSchema.CallToolResult, McpSchema.InvalidParams | McpSchema.InternalError>;
  readonly token: string;
  readonly hostToken: string;
  readonly isHost: (id: string) => boolean | undefined;
  readonly open: (
    id: string,
    workspaceRoot: string | undefined,
    host: boolean,
  ) => Effect.Effect<void>;
  readonly attach: (id: string) => boolean;
  readonly probed: Effect.Effect<void>;
  readonly caller: (id: string | undefined) => DeviceCaller["Service"];
  readonly call: <A, E, R>(
    id: string | undefined,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly close: (id: string) => Effect.Effect<void>;
  readonly stopping: Effect.Effect<void>;
}

export const serveDevice = Effect.fn("serveDevice")(function* <E, R, ListenE, ListenR>(
  deviceLayer: Layer.Layer<DeviceService, E, R>,
  listen: (options: DeviceTransportOptions) => Effect.Effect<number, ListenE, ListenR>,
) {
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const endpoint = yield* deviceEndpointPath(config.stateDir);
  const directory = path.dirname(endpoint);
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const acquired = yield* holdServerOwnershipLock(path.join(directory, "ownership")).pipe(
    Effect.as(true),
    Effect.catchTags({
      ServerAlreadyRunningError: (cause) =>
        readDeviceEndpoint(endpoint).pipe(
          Effect.mapError(() => new DeviceServerNotReadyError({ cause })),
          Effect.as(false),
        ),
    }),
    Effect.retry({
      while: (error) => error._tag === "DeviceServerNotReadyError",
      schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "15 seconds" })),
    }),
  );
  if (!acquired) return;
  const random = yield* SecureRandom.SecureRandom;
  const token = `${yield* random.uuidV4()}${yield* random.uuidV4()}`;
  const hostToken = `${yield* random.uuidV4()}${yield* random.uuidV4()}`;
  const configuration = yield* Layer.build(standaloneConfigurationLayer);
  const store = Context.get(configuration, StandaloneConfiguration);
  const device = Context.get(
    yield* Layer.build(deviceLayer.pipe(Layer.provide(Layer.succeedContext(configuration)))),
    DeviceService,
  );
  const scope = yield* Effect.scope;
  const sessions = new Map<
    string,
    {
      readonly workspaceRoot: string | undefined;
      readonly host: boolean;
      readonly calls: Set<Fiber.Fiber<unknown, unknown>>;
      state: "pending" | "leased" | "closing";
    }
  >();
  const isLive = (id: string) => {
    const state = sessions.get(id)?.state;
    return state === "pending" || state === "leased";
  };
  const close = (id: string) =>
    Effect.suspend(() => {
      const session = sessions.get(id);
      if (session === undefined || session.state === "closing") return Effect.void;
      session.state = "closing";
      return Fiber.interruptAll(session.calls).pipe(
        Effect.andThen(device.close({ threadId: ThreadId.make(id) })),
        Effect.ignore({ log: true }),
        Effect.andThen(Clock.currentTimeMillis),
        Effect.map((now) => {
          sessions.delete(id);
          if (sessions.size === 0) idleSince = now;
        }),
        Effect.uninterruptible,
      );
    });
  const apply = Effect.fnUntraced(function* (settings: DeviceConfiguration) {
    const previous = yield* store.current;
    yield* store.replace(settings);
    if (
      previous?.enableDeviceSupport !== settings.enableDeviceSupport ||
      previous?.enableAgentDeviceAccess !== settings.enableAgentDeviceAccess ||
      previous?.deviceOnboardingCompleted !== settings.deviceOnboardingCompleted
    ) {
      yield* device.configure(
        {
          enabled: settings.enableDeviceSupport,
          ...(previous?.enableAgentDeviceAccess === settings.enableAgentDeviceAccess
            ? {}
            : { agentAccessEnabled: settings.enableAgentDeviceAccess }),
          onboardingCompleted: settings.deviceOnboardingCompleted,
        },
        { refreshDevices: false },
      );
    }
  });
  const refresh = (force?: boolean) =>
    store.lock.withPermit(
      store.readSourceChange(force).pipe(
        Effect.flatMap((settings) => (settings === undefined ? Effect.void : apply(settings))),
        Effect.uninterruptible,
      ),
    );
  yield* store.sourceChanges.pipe(
    Stream.runForEach(() =>
      refresh(true).pipe(
        Effect.catch(() => Effect.logWarning("Could not refresh device configuration.")),
      ),
    ),
    Effect.forkScoped,
  );
  let idleSince = yield* Clock.currentTimeMillis;
  const stopping = yield* Deferred.make<void>();
  const port = yield* listen({
    version: packageJson.version,
    device,
    configure: (payload) =>
      decodeConfiguration(payload, { onExcessProperty: "error" }).pipe(
        Effect.mapError(
          () =>
            new McpSchema.InvalidParams({
              message: "Invalid device configuration. Check the required fields and their types.",
            }),
        ),
        Effect.flatMap((settings) =>
          store.lock.withPermit(
            apply(settings).pipe(
              Effect.mapError(
                () =>
                  new McpSchema.InternalError({
                    message: "Could not apply the device configuration.",
                  }),
              ),
              Effect.uninterruptible,
            ),
          ),
        ),
        Effect.as({ content: [{ type: "text" as const, text: "Device configuration applied." }] }),
      ),
    token,
    hostToken,
    isHost: (id) => (isLive(id) ? sessions.get(id)?.host : undefined),
    probed: Clock.currentTimeMillis.pipe(
      Effect.map((now) => {
        if (sessions.size === 0) idleSince = now;
      }),
    ),
    attach: (id) => {
      const session = sessions.get(id);
      if (session === undefined || session.state === "closing") return false;
      session.state = "leased";
      return true;
    },
    call: (id, effect) =>
      Effect.suspend(() => {
        const session = id === undefined ? undefined : sessions.get(id);
        if (session === undefined || session.state === "closing") return effect;
        return Effect.forkChild(effect, { startImmediately: false }).pipe(
          Effect.flatMap((fiber) => {
            session.calls.add(fiber);
            return (session.state === "closing" ? Fiber.interrupt(fiber) : Effect.void).pipe(
              Effect.andThen(Fiber.join(fiber)),
              Effect.ensuring(Effect.sync(() => session.calls.delete(fiber))),
            );
          }),
        );
      }),
    caller: (id) => ({
      workspaceRoot: Effect.fn("DeviceCaller.workspaceRoot")((threadId) =>
        Effect.sync(() => sessions.get(threadId)?.workspaceRoot),
      ),
      requireDeviceAccess: refresh().pipe(
        Effect.mapError(() => deviceAccessOff()),
        Effect.andThen(store.current),
        Effect.flatMap((settings) =>
          settings === undefined
            ? Effect.fail(
                new DeviceToolUnavailableError({
                  reason:
                    "Agent device access is turned off until a host configures the device server.",
                }),
              )
            : id !== undefined && isLive(id) && deviceAccessWithoutProject(settings)
              ? Effect.succeed(ThreadId.make(id))
              : Effect.fail(deviceAccessOff()),
        ),
      ),
    }),
    open: (id, workspaceRoot, host) =>
      Effect.sync(() => {
        sessions.set(id, { workspaceRoot, host, calls: new Set(), state: "pending" });
      }).pipe(
        Effect.andThen(
          Effect.sleep(leaseAttachTimeout).pipe(
            Effect.andThen(
              Effect.suspend(() =>
                sessions.get(id)?.state === "pending" ? close(id) : Effect.void,
              ),
            ),
            Effect.forkIn(scope),
          ),
        ),
        Effect.asVoid,
      ),
    close,
    stopping: Deferred.await(stopping),
  });
  yield* Effect.addFinalizer(() => Deferred.succeed(stopping, undefined));
  idleSince = yield* Clock.currentTimeMillis;
  const temporary = `${endpoint}.${process.pid}.tmp`;
  yield* Effect.addFinalizer(() =>
    fs.remove(endpoint, { force: true }).pipe(Effect.ignore({ log: true })),
  );
  yield* Effect.addFinalizer(() =>
    fs.remove(temporary, { force: true }).pipe(Effect.ignore({ log: true })),
  );
  const published: DeviceEndpoint = {
    pid: process.pid,
    port,
    token,
    hostToken,
    version: packageJson.version,
  };
  yield* fs.writeFileString(temporary, yield* encodeEndpoint(published), {
    mode: 0o600,
    flag: "wx",
  });
  yield* fs.rename(temporary, endpoint);
  while (sessions.size > 0 || (yield* Clock.currentTimeMillis) - idleSince < idleGraceMillis) {
    yield* Effect.sleep("100 millis");
  }
});
