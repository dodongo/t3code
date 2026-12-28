import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";

import { baseDirFlag } from "../cli/config.ts";

export const refreshProvidersCommand = Command.make("refresh-providers", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Refresh provider versions and models if the local T3 Code server is running.",
  ),
  Command.withHandler(
    Effect.fn("cli.settings.refreshProviders")(function* (flags) {
      const { withRunningServerRpc } = yield* Effect.promise(
        () => import("../cli/runningServerRpc.ts"),
      );
      const result = yield* withRunningServerRpc(
        flags,
        {
          scope: AuthOrchestrationReadScope,
          label: "t3 settings refresh-providers",
          timeout: Duration.minutes(5),
        },
        (client) =>
          client[WS_METHODS.serverRefreshProviders]({ refreshModels: true, omitProviders: true }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CliError.UserError({
              cause,
              userMessage: "Could not refresh providers in the running T3 Code server.",
            }),
        ),
      );
      yield* Console.log(
        Option.isSome(result)
          ? "Refreshed T3 Code providers."
          : "T3 Code is not running. Skipped provider refresh.",
      );
    }),
  ),
);
