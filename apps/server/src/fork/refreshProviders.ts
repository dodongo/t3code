import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { AGENT_STACK_IDENTITIES } from "@t3tools/shared/agentStack";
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
          Effect.gen(function* () {
            const refresh = client[WS_METHODS.serverRefreshProviders];
            const { providers } = yield* refresh({});
            const stackIds: readonly string[] = AGENT_STACK_IDENTITIES.map(([id]) => id);
            if (!providers.some((provider) => provider.instanceId === "codex-stack")) {
              yield* refresh({ refreshModels: true, omitProviders: true });
              return false;
            }
            const snapshots = new Map(
              providers.map((provider) => [String(provider.instanceId), provider]),
            );
            let refreshFailed = false;
            yield* Effect.forEach(
              providers,
              Effect.fnUntraced(function* (provider) {
                const { instanceId } = provider;
                if (
                  !provider.enabled ||
                  !provider.installed ||
                  (stackIds.includes(instanceId) && provider.auth.status === "unauthenticated")
                )
                  return;
                const result = yield* refresh({ instanceId, refreshModels: true }).pipe(
                  Effect.result,
                );
                if (result._tag === "Failure") {
                  refreshFailed = true;
                  snapshots.delete(instanceId);
                } else {
                  const current = result.success.providers.find(
                    (entry) => entry.instanceId === instanceId,
                  );
                  if (current) snapshots.set(instanceId, current);
                  else snapshots.delete(instanceId);
                }
              }),
              { concurrency: 2, discard: true },
            );
            let signedOut = false;
            for (const id of stackIds) {
              const provider = snapshots.get(id);
              const auth =
                provider?.enabled && provider.installed ? provider.auth.status : "unknown";
              signedOut ||= auth === "unauthenticated";
              const status =
                auth === "authenticated"
                  ? "signed in"
                  : auth === "unauthenticated"
                    ? "signed out"
                    : "unavailable/unknown";
              yield* Console.log(id + ": " + status);
            }
            if (signedOut)
              yield* Console.log('On the host, open T3 and choose "Sign in to Agent Stack".');
            return refreshFailed;
          }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CliError.UserError({
              cause,
              userMessage: "Could not refresh providers in the running T3 Code server.",
            }),
        ),
      );
      if (Option.getOrElse(result, () => false)) {
        return yield* new CliError.UserError({
          cause: undefined,
          userMessage: "One or more providers could not refresh.",
        });
      }
      yield* Console.log(
        Option.isSome(result)
          ? "Refreshed T3 Code providers."
          : "T3 Code is not running. Skipped provider refresh.",
      );
    }),
  ),
);
