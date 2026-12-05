import { Command, GlobalFlag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

const serveCommand = Command.make("serve", authLocationFlags).pipe(
  Command.withDescription("Run the shared T3 Code device server."),
  Command.withHandler(
    Effect.fn("cli.device.serve")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
      const { devices, serveDevice } = yield* Effect.promise(
        () => import("../device/deviceServe.ts"),
      );
      const { t3DeviceConfigurationLayer } = yield* Effect.promise(
        () => import("../device/t3DeviceConfiguration.ts"),
      );
      const { listenForDeviceMcp } = yield* Effect.promise(() => import("../mcp/McpHttpServer.ts"));
      yield* serveDevice(devices, listenForDeviceMcp).pipe(
        Effect.provide(t3DeviceConfigurationLayer.pipe(Layer.provideMerge(ManagedPolicy.layer))),
        Effect.provideService(ServerConfig, config),
        Effect.scoped,
        Effect.provide(FetchHttpClient.layer),
      );
    }),
  ),
);

export const deviceCommand = Command.make("device").pipe(Command.withSubcommands([serveCommand]));
