import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { fixPath } from "../os-jank.ts";
import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

const serveFlags = {
  ...authLocationFlags,
  devStateDir: Flag.Boolean("dev-state-dir").pipe(
    Flag.withDescription(
      "Keep state under dev in the base directory, as a T3 Code dev server does.",
    ),
    Flag.withDefault(false),
  ),
};

const serveCommand = Command.make("serve", serveFlags).pipe(
  Command.withDescription("Run the shared T3 Code device server."),
  Command.withHandler(
    Effect.fn("cli.device.serve")(function* ({ devStateDir, ...flags }) {
      const config = yield* resolveCliAuthConfig(
        flags,
        yield* GlobalFlag.LogLevel,
        devStateDir ? { stateDirName: "dev" } : undefined,
      );
      yield* fixPath({ shellEnvironmentPrepared: config.shellEnvironmentPrepared });
      const { serveDevice } = yield* Effect.promise(() => import("@dotfiles/device/DeviceServer"));
      const { t3DeviceConfigurationLayer } = yield* Effect.promise(
        () => import("../device/t3DeviceConfiguration.ts"),
      );
      const { t3Devices } = yield* Effect.promise(() => import("../device/standaloneMcp.ts"));
      const { deviceRpcRoutes } = yield* Effect.promise(
        () => import("../device/deviceRpcServer.ts"),
      );
      const { deviceServerBuild } = yield* Effect.promise(
        () => import("../device/deviceServerBuild.ts"),
      );
      const { deviceAccessOff } = yield* Effect.promise(() => import("../device/deviceAccess.ts"));
      yield* serveDevice(t3Devices, {
        baseDir: config.baseDir,
        stateDir: config.stateDir,
        environmentIdPath: config.environmentIdPath,
        version: deviceServerBuild,
        accessOffReason: deviceAccessOff().reason,
        routes: deviceRpcRoutes,
      }).pipe(
        Effect.provide(t3DeviceConfigurationLayer.pipe(Layer.provideMerge(ManagedPolicy.layer))),
        Effect.provideService(ServerConfig, config),
        Effect.scoped,
        Effect.provide(FetchHttpClient.layer),
      );
    }),
  ),
);

export const deviceCommand = Command.make("device").pipe(Command.withSubcommands([serveCommand]));
