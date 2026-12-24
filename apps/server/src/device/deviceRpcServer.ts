import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { DeviceService } from "@dotfiles/device/DeviceService";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";

import { DeviceClient, layerLocal } from "./DeviceClient.ts";
import { DeviceHostRpcs, handlers } from "./DeviceHostRpcs.ts";
import type { DeviceTransportOptions } from "@dotfiles/device/DeviceServer";

export const deviceRpcRoutes = (options: DeviceTransportOptions) =>
  HttpRouter.add(
    "GET",
    "/rpc",
    Effect.gen(function* () {
      if (Deferred.isDoneUnsafe(options.stopping)) return HttpServerResponse.empty({ status: 503 });
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.authorization !== `Bearer ${options.hostToken}`) {
        return HttpServerResponse.empty({ status: 401 });
      }
      if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
      const threads = new Set<ThreadId>();
      const scope = yield* Effect.scope;
      const track = <A, E>(threadId: ThreadId, call: Effect.Effect<A, E>) =>
        Effect.sync(() => threads.add(threadId)).pipe(Effect.andThen(call));
      const client = Layer.effect(
        DeviceClient,
        Effect.map(DeviceClient, (local) => ({
          ...local,
          applySettings: options.applySettings,
          open: (input, context) => track(input.threadId, local.open(input, context)),
          device_list: (threadId, input) => track(threadId, local.device_list(threadId, input)),
          device_open: (threadId, root, input) =>
            track(threadId, local.device_open(threadId, root, input)),
          device_screenshot: (threadId, input) =>
            track(threadId, local.device_screenshot(threadId, input)),
          device_close: (threadId, input) => track(threadId, local.device_close(threadId, input)),
        })),
      ).pipe(
        Layer.provide(layerLocal),
        Layer.provide(Layer.succeed(DeviceService, options.device)),
      );
      return yield* RpcServer.toHttpEffectWebsocket(DeviceHostRpcs, {
        disableFatalDefects: true,
      }).pipe(
        Effect.flatMap((serve) =>
          Effect.raceFirst(
            serve,
            Deferred.await(options.stopping).pipe(Effect.as(HttpServerResponse.empty())),
          ).pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              Object.create(request, {
                upgrade: {
                  value: request.upgrade.pipe(
                    Effect.tap(() =>
                      options.connectRpc(threads).pipe(Effect.provideService(Scope.Scope, scope)),
                    ),
                  ),
                },
              }),
            ),
          ),
        ),
        Effect.provide(
          handlers.pipe(Layer.provide(client), Layer.provideMerge(RpcSerialization.layerJson)),
        ),
        Effect.scoped,
      );
    }),
  );
