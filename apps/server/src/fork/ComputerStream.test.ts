import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeNet from "node:net";
import * as HttpClient from "effect/http/HttpClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { AuthTerminalOperateScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";

import { realTest } from "../../testkit/realTest.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ComputerStream from "./ComputerStream.ts";
const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-computer-stream-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

realTest(it.effect)(
  "requires terminal access, relays binary desktop data and closes on revocation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "computer-" });
      const bin = `${home}/.local/bin`;
      yield* fs.makeDirectory(bin, { recursive: true });
      const socketPath = `${home}/rfb`;
      const launcher = `${bin}/cu-desktop`;
      yield* fs.writeFileString(
        launcher,
        `#!/bin/sh\n[ "$1" = ensure ] && echo '${socketPath}'\n`,
        {
          mode: 0o700,
        },
      );
      const upstreamClosed = Promise.withResolvers<void>();
      const server = NodeNet.createServer((socket) => {
        socket.once("close", upstreamClosed.resolve);
        socket.write(Uint8Array.of(0x83));
        socket.pipe(socket);
      });
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<void>((resolve, reject) =>
              server.once("error", reject).listen(socketPath, resolve),
            ),
        ),
        () => Effect.sync(() => server.close()),
      );
      const services = yield* Layer.build(
        HttpRouter.serve(ComputerStream.routeLayer, { disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(layerAuth),
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, home)),
        ),
      );
      const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
      const sessions = Context.get(services, SessionStore.SessionStore);
      const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
      const ticketFor = Effect.fnUntraced(function* (
        scope: typeof AuthTerminalOperateScope | typeof AuthOrchestrationOperateScope,
      ) {
        const session = yield* auth.issueSession({ scopes: [scope] });
        const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
        return { session, query: `?wsTicket=${encodeURIComponent(Redacted.value(ticket))}` };
      });
      const denied = yield* ticketFor(AuthOrchestrationOperateScope);
      const probe = (query: string) => HttpClient.get(`${origin}/api/computer${query}`);
      expect((yield* probe(denied.query)).status).not.toBe(200);
      const { session, query } = yield* ticketFor(AuthTerminalOperateScope);
      const response = yield* probe(query);
      expect(yield* response.json).toEqual({ available: true });
      const client = yield* Effect.acquireRelease(
        Effect.sync(
          () => new WebSocket(`${origin.replace(/^http/, "ws")}/api/computer/ws${query}`),
        ),
        (socket) => Effect.sync(() => socket.close()),
      );
      client.binaryType = "arraybuffer";
      const received = Promise.withResolvers<void>();
      const frames: number[] = [];
      client.addEventListener("error", () => received.reject(new Error("Desktop proxy failed")));
      client.addEventListener("message", ({ data }) => {
        frames.push(...new Uint8Array(data as ArrayBuffer));
        if (frames.length === 1) client.send(Uint8Array.of(0, 0xff));
        else received.resolve();
      });
      yield* Effect.promise(() => received.promise);
      expect(frames).toEqual([0x83, 0, 0xff]);
      const closed = new Promise<void>((resolve) =>
        client.addEventListener("close", () => resolve(), { once: true }),
      );
      yield* sessions.revoke(session.sessionId);
      yield* Effect.promise(() => Promise.all([closed, upstreamClosed.promise]));
    }).pipe(Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer))),
);
