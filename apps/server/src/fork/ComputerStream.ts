import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import { AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Socket from "effect/socket/Socket";

import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";

const pump = Effect.fn("ComputerStream.pump")(function* (
  source: Socket.Socket,
  sink: Socket.Socket,
) {
  const { pull } = yield* source.reader;
  const writer = yield* sink.writer;
  while (true) yield* writer.writeAll(yield* pull);
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const launcher = path.join(yield* HostProcess.HomeDirectory, ".local/bin/cu-desktop");
    const available =
      (yield* HostProcess.Platform) === "linux"
        ? fs.access(launcher, { ok: true }).pipe(Effect.isSuccess)
        : Effect.succeed(false);
    yield* router.add(
      "GET",
      "/api/computer",
      Effect.gen(function* () {
        yield* authenticateMediaRequest(AuthTerminalOperateScope);
        return HttpServerResponse.jsonUnsafe(
          { available: yield* available },
          { headers: { "cache-control": "no-store" } },
        );
      }),
    );
    yield* router.add(
      "GET",
      "/api/computer/ws",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
        if (request.headers.upgrade?.toLowerCase() !== "websocket" || !(yield* available)) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const sessions = yield* SessionStore.SessionStore;
        const incoming = NodeHttpServerRequest.toIncomingMessage(request);
        delete incoming.headers["sec-websocket-extensions"];
        const stream = Effect.scoped(
          Effect.gen(function* () {
            const client = yield* request.upgrade;
            const socketPath = (yield* spawner
              .string(ChildProcess.make(launcher, ["ensure"], { stderr: "inherit" }))
              .pipe(Effect.timeout("20 seconds"))).trim();
            if (!path.isAbsolute(socketPath))
              return yield* Effect.fail({ _tag: "DesktopUnavailable" } as const);
            const desktop = yield* NodeSocket.makeNet({
              path: socketPath,
              openTimeout: "5 seconds",
            });
            return yield* Effect.raceFirst(pump(desktop, client), pump(client, desktop));
          }),
        );
        yield* Effect.raceFirst(stream, sessions.awaitInvalidation(session.sessionId)).pipe(
          Effect.catch((error) =>
            Socket.isSocketError(error) && error.reason._tag === "SocketCloseError"
              ? Effect.void
              : failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
          ),
          Effect.ensuring(Effect.sync(() => incoming.socket.destroy())),
        );
        return HttpServerResponse.empty();
      }),
    );
  }),
);
