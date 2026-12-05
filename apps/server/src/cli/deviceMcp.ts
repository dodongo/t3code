import * as Cause from "effect/Cause";
import { Command, GlobalFlag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { deviceEndpointPath } from "./deviceEndpoint.ts";

class DeviceShimError extends Schema.TaggedError<DeviceShimError>()("DeviceShimError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "T3 device shim failed";
  }
}

const mcpCommand = Command.make("mcp", authLocationFlags).pipe(
  Command.withDescription("Forward device tools over standard input and output."),
  Command.withHandler(
    Effect.fn("cli.device.mcp")(
      function* (flags) {
        const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
        const { runDeviceShim } = yield* Effect.promise(() => import("./deviceShim.ts"));
        const serveArgs = [
          ...Option.match(flags.baseDir, {
            onNone: () => [],
            onSome: (baseDir) => ["--base-dir", baseDir],
          }),
          ...Option.match(flags.devUrl, {
            onNone: () => [],
            onSome: (url) => ["--dev-url", url.href],
          }),
        ];
        yield* Effect.tryPromise({
          try: (signal) =>
            runDeviceShim(
              {
                endpointPath: deviceEndpointPath(config.stateDir),
                serveArgs,
                workspaceRoot: config.cwd,
              },
              {
                stdin: process.stdin,
                write: (line) => {
                  process.stdout.write(line);
                },
                signal,
              },
            ),
          catch: (cause) => new DeviceShimError({ cause }),
        });
      },
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        return Effect.logError(cause).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = 1;
            }),
          ),
        );
      }),
      Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)])),
    ),
  ),
);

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

export const deviceCommand = Command.make("device").pipe(
  Command.withSubcommands([mcpCommand, serveCommand]),
);
