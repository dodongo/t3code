import * as SecureRandom from "effect/crypto/SecureRandom";
import { ThreadId } from "@t3tools/contracts";
import { Command, GlobalFlag } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import { ServerConfig } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { authLocationFlags, resolveCliAuthConfig } from "./config.ts";

const mcpCommand = Command.make("mcp", authLocationFlags).pipe(
  Command.withDescription("Serve T3 Code device tools over standard input and output."),
  Command.withHandler(
    Effect.fn("cli.device.mcp")(
      function* (flags) {
        const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
        const random = yield* SecureRandom.SecureRandom;
        const threadId = ThreadId.make(yield* random.uuidV4());
        const { deviceMcpLayer } = yield* Effect.promise(
          () => import("../device/standaloneMcp.ts"),
        );
        yield* Layer.build(
          deviceMcpLayer(threadId, process.cwd()).pipe(
            Layer.provide(ManagedPolicy.layer),
            Layer.provide(Layer.succeed(ServerConfig, config)),
          ),
        );
        return yield* Effect.never;
      },
      Effect.provide(Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)])),
    ),
  ),
);

export const deviceCommand = Command.make("device").pipe(Command.withSubcommands([mcpCommand]));
