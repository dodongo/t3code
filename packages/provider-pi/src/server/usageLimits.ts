import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { providerProbeEnvironment } from "@t3tools/provider-core/server/snapshotProbe";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { PiSettings } from "../settings.ts";
import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import { makePiRpcConnection, piRecordString, PiRpcError } from "./rpc.ts";

export class PiUsageLimits extends Context.Service<
  PiUsageLimits,
  (
    readStatus: (
      env: Readonly<Record<string, string>>,
      key: string,
    ) => Effect.Effect<string | undefined, "probeFailed">,
  ) => Effect.Effect<ServerProviderUsageLimits>
>()("@t3tools/provider-pi/server/usageLimits/PiUsageLimits") {}

export const readPiUsageStatus = Effect.fn("PiDriver.readUsageStatus")(function* (
  settings: PiSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string,
  key: string,
) {
  const args = resolvePiLaunchArgs(settings.launchArgs);
  if (!args.ok) return yield* new PiRpcError({ operation: "launch" });
  const launch = buildPiRpcLaunch({
    launchArgs: args.args,
    environment: providerProbeEnvironment(environment),
    mcpSession: undefined,
    extensionPath: undefined,
    ephemeral: true,
    shortLived: true,
    disableTools: true,
  });
  const connection = yield* makePiRpcConnection({
    command: settings.binaryPath || "pi",
    ...launch,
    cwd,
  });
  yield* connection.request({ type: "get_state" }, 10_000);
  const events = yield* Queue.clear(connection.events);
  const status = events.findLast(
    (event) =>
      event.type === "extension_ui_request" &&
      event.method === "setStatus" &&
      event.statusKey === key,
  );
  return piRecordString(status, "statusText");
}, Effect.scoped);
