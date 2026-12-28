import * as NodeWS from "@effect/platform-node/NodeWS";
import type { AuthOrchestrationReadScope, AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import {
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Socket from "effect/socket/Socket";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveCliAuthConfig, type CliAuthLocationFlags } from "./config.ts";

export const withRunningServerRpc = Effect.fn("cli.withRunningServerRpc")(function* <A, E>(
  flags: CliAuthLocationFlags,
  options: {
    readonly scope: typeof AuthOrchestrationReadScope | typeof AuthDiagnosticsReadScope;
    readonly label: string;
    readonly timeout: Duration.Duration;
  },
  use: (
    client: RpcClient.FromGroup<typeof WsRpcGroup, RpcClientError.RpcClientError>,
  ) => Effect.Effect<A, E>,
) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(state)) return Option.none<A>();
  const url = new URL("/ws", state.value.origin);
  url.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL_VERSION));
  url.searchParams.set(CLIENT_CAPABILITIES_QUERY_PARAM, HTTP_USAGE_LIMIT_SOURCES_CAPABILITY);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

  return yield* Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* Effect.acquireUseRelease(
      auth.issueSession({
        scopes: [options.scope],
        subject: "cli",
        label: options.label,
        ttl: Duration.sum(options.timeout, Duration.seconds(30)),
      }),
      (authSession) =>
        Effect.gen(function* () {
          const protocolLayer = RpcClient.layerProtocolSocket().pipe(
            Layer.provide(
              Socket.layerWebSocket(url.toString(), {
                headers: { authorization: `Bearer ${authSession.token}` },
              }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
            ),
            Layer.provide(RpcSerialization.layerJson),
          );
          return yield* RpcClient.make(WsRpcGroup).pipe(
            Effect.flatMap(use),
            Effect.scoped,
            Effect.provide(protocolLayer),
            Effect.timeout(options.timeout),
          );
        }),
      (session) => auth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
    );
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerConfig.layer(config)),
      ),
    ),
    Effect.provideService(Logger.LogToStderr, true),
    Effect.asSome,
  );
});
