import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as NodeSocket from "@effect/platform-node/NodeSocket";

import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import type * as Socket from "effect/socket/Socket";
import { requestUrl } from "../requestUrl.ts";
import { ForkHooks } from "./ForkHooks.ts";

const unavailable = HttpServerResponse.empty({
  status: 404,
  headers: { "cache-control": "no-store" },
});

export const voiceRoute = (directory: string) =>
  HttpRouter.add(
    "GET",
    "/api/voice",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = Option.getOrUndefined(requestUrl(request));
      const token = /^voice-v1, *([A-Za-z0-9_-]{43})$/.exec(
        request.headers["sec-websocket-protocol"] ?? "",
      )?.[1];
      if (
        !token ||
        !url ||
        url.search ||
        request.headers.origin !== url.origin ||
        request.headers.upgrade?.toLowerCase() !== "websocket" ||
        (url.protocol !== "https:" && url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
      )
        return unavailable;
      const hooks = yield* ForkHooks;
      if (!hooks.mcpAppServerAllowed || !(yield* hooks.mcpAppServerAllowed("voice")))
        return unavailable;
      const id = Buffer.from(
        yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${url.origin}#${token}`)),
        ),
      ).toString("base64url");
      const path = `${directory}/${id}`;
      if (Buffer.byteLength(path) > 103) return unavailable;
      const connection = NodeHttpServerRequest.toIncomingMessage(request).socket;
      const relay = Effect.fnUntraced(function* (
        reader: Socket.Reader,
        writer: Socket.Writer,
        sending: boolean,
      ) {
        while (true) {
          const chunks = yield* reader.pull;
          if (
            chunks.some((chunk) => chunk.length > 65536) ||
            (sending && connection.writableLength > 1048576)
          )
            return;
          yield* writer.writeAll(chunks);
        }
      });
      return yield* Effect.gen(function* () {
        const local = yield* NodeSocket.makeNet({
          path,
          openTimeout: "2 seconds",
          chunkSize: 4,
        });
        const input = yield* local.reader;
        const output = yield* local.writer;
        const client = yield* request.upgrade;
        const fromBrowser = yield* client.reader;
        const toBrowser = yield* client.writer;
        yield* Effect.raceFirst(
          relay(input, toBrowser, true),
          relay(fromBrowser, output, false),
        ).pipe(Effect.ignore);
        return HttpServerResponse.empty();
      }).pipe(
        Effect.scoped,
        Effect.orElseSucceed(() => unavailable),
      );
    }),
  );

export const layerVoice = voiceRoute(`${NodeOS.homedir()}/.local/share/voice-mcp/sockets`);
