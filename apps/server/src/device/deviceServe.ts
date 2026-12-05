import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { ThreadId } from "@t3tools/contracts";
import { DeviceService } from "@t3tools/device/DeviceService";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServer } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import {
  type DeviceEndpoint,
  deviceEndpointPath,
  readDeviceEndpoint,
} from "../cli/deviceEndpoint.ts";
import { createGuardedHttpServer } from "../httpResponseErrorGuard.ts";
import { ServerConfig } from "../config.ts";
import { deviceHttpLayer, provideRegistrationServices } from "../mcp/McpHttpServer.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";
import { readSettingsFileFromDisk } from "../serverSettings.ts";
import { deviceAccessOff, deviceAccessWithoutProject } from "./deviceAccess.ts";
export { devices } from "./standaloneMcp.ts";
import { registrations } from "./standaloneMcp.ts";

const idleGraceMillis = 30_000;
const leaseAttachTimeout = "10 seconds";
const encodeEndpoint = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class DeviceServerNotReadyError extends Schema.TaggedError<DeviceServerNotReadyError>()(
  "DeviceServerNotReadyError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Another T3 device server held the lock for 15 seconds without answering";
  }
}

export const serveDevice = Effect.fn("serveDevice")(function* <E, R>(
  deviceLayer: Layer.Layer<DeviceService, E, R>,
) {
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const endpoint = deviceEndpointPath(config.stateDir);
  const directory = path.dirname(endpoint);
  yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  const acquired = yield* holdServerOwnershipLock(path.join(directory, "ownership")).pipe(
    Effect.as(true),
    Effect.catchTags({
      ServerAlreadyRunningError: (cause) =>
        Effect.tryPromise({
          try: () => readDeviceEndpoint(endpoint),
          catch: () => new DeviceServerNotReadyError({ cause }),
        }).pipe(Effect.as(false)),
    }),
    Effect.retry({
      while: (error) => error._tag === "DeviceServerNotReadyError",
      schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: "15 seconds" })),
    }),
  );
  if (!acquired) return;
  const random = yield* SecureRandom.SecureRandom;
  const token = `${yield* random.uuidV4()}${yield* random.uuidV4()}`;
  const services = yield* Effect.context<
    ServerConfig | ManagedPolicy.ManagedPolicy | FileSystem.FileSystem
  >();
  const device = Context.get(yield* Layer.build(deviceLayer), DeviceService);
  const scope = yield* Effect.scope;
  const sessions = new Map<
    string,
    {
      readonly workspaceRoot: string;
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
  let idleSince = yield* Clock.currentTimeMillis;
  const routes = deviceHttpLayer(
    packageJson.version,
    registrations.pipe(
      Layer.provide(provideRegistrationServices<DeviceService>().layer),
      Layer.provide(Layer.succeed(DeviceService, device)),
    ),
    {
      token,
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
        requireDeviceAccess: readSettingsFileFromDisk.pipe(
          Effect.provideContext(services),
          Effect.flatMap((file) =>
            id !== undefined &&
            isLive(id) &&
            file.valid &&
            deviceAccessWithoutProject(file.settings)
              ? Effect.succeed(ThreadId.make(id))
              : Effect.fail(deviceAccessOff()),
          ),
        ),
      }),
      open: (id, workspaceRoot) =>
        Effect.sync(() => {
          sessions.set(id, { workspaceRoot, calls: new Set(), state: "pending" });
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
    },
  );
  const listener = yield* Layer.build(
    HttpRouter.serve(routes, { disableLogger: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(createGuardedHttpServer, { host: "127.0.0.1", port: 0 }),
      ),
    ),
  );
  const { address } = Context.get(listener, HttpServer.HttpServer);
  if (address._tag !== "InetAddressV4") return yield* Effect.die("Expected an IPv4 listener");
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
    port: address.port,
    token,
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
