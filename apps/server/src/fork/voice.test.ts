import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import { ForkHooks } from "./ForkHooks.ts";
import { voiceRoute } from "./voice.ts";

it.effect(
  "relays one same-origin voice session only with the app enabled and the matching capability",
  () =>
    Effect.gen(function* () {
      const dir = "/tmp";
      let allowed = false;
      const services = yield* Layer.build(
        HttpRouter.serve(voiceRoute(dir), { disableListenLog: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(
            Layer.mock(ForkHooks, {
              mcpAppServerAllowed: (name) => Effect.succeed(name === "voice" && allowed),
            }),
          ),
        ),
      );
      const origin = HttpServer.formatAddress(
        Context.get(services, HttpServer.HttpServer).address,
      ).replace("0.0.0.0", "127.0.0.1");
      const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const hash = yield* Effect.promise(() =>
        crypto.subtle.digest("SHA-256", new TextEncoder().encode(origin + "#" + token)),
      );
      const path = dir + "/" + Buffer.from(hash).toString("base64url");
      const server = NodeNet.createServer((socket) => {
        server.close();
        socket.on("data", (frame) => {
          socket.write(frame);
          socket.write(Buffer.alloc(2 * 1024 * 1024, 0x61));
        });
      });
      yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<void>((resolve, reject) =>
              server.once("error", reject).listen(path, resolve),
            ),
        ),
        () =>
          Effect.sync(() => {
            if (server.listening) server.close();
          }),
      );
      const trySession = (protocols: string[], source = origin) =>
        Effect.promise(
          () =>
            new Promise<number | string>((resolve, reject) => {
              const ws = new NodeWS.WebSocket(
                `${origin.replace("http:", "ws:")}/api/voice`,
                protocols,
                { origin: source },
              );
              ws.once("error", reject);
              ws.once("unexpected-response", (_, res) => {
                res.destroy();
                resolve(res.statusCode ?? 0);
              });
              const received: Buffer[] = [];
              let total = 0;
              ws.once("open", () => ws.send(Buffer.from("sound")));
              ws.on("message", (data: Buffer) => {
                received.push(data);
                total += data.length;
                if (total >= 5 + 2 * 1024 * 1024) ws.close();
              });
              ws.once("close", () =>
                resolve(
                  ws.extensions +
                    ":" +
                    Buffer.concat(received).subarray(0, 5).toString() +
                    ":" +
                    total,
                ),
              );
            }),
        );
      const valid = ["voice-v1", token];
      expect(yield* trySession(valid)).toBe(404);
      allowed = true;
      expect(yield* trySession([])).toBe(404);
      expect(yield* trySession(valid, "https://unrelated.test")).toBe(404);
      expect(
        yield* trySession([
          "voice-v1",
          Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
        ]),
      ).toBe(404);
      expect(yield* trySession(valid)).toBe(":sound:2097157");
      expect(yield* trySession(valid)).toBe(404);
    }),
);
