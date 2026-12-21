import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type * as Socket from "effect/socket/Socket";

export class BrowserProviderError extends Schema.TaggedError<BrowserProviderError>()(
  "BrowserProviderError",
  { message: Schema.String },
) {}
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const windowProof = Schema.Struct({
  pid: Schema.Int,
  exe: Schema.String,
  started: Schema.Int,
  windows: Schema.Int,
  window: Schema.Int,
  title: Schema.String,
  targetId: Schema.NonEmptyString,
  bounds: Schema.Struct({ x: Schema.Int, y: Schema.Int, width: Schema.Int, height: Schema.Int }),
});
const decodeCommand = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.Int,
      method: Schema.String,
      sessionId: Schema.optional(Schema.String),
      params: Schema.optional(Schema.JsonObject),
    }),
  ),
);
const pageMethods = new Set([
  "Page.enable",
  "Page.getFrameTree",
  "Page.getLayoutMetrics",
  "Page.captureScreenshot",
  "DOM.getDocument",
  "DOM.focus",
  "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getBoxModel",
  "DOM.getNodeForLocation",
  "DOMSnapshot.captureSnapshot",
  "Accessibility.getFullAXTree",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Input.insertText",
  "Input.dispatchMouseEvent",
  "Emulation.setFocusEmulationEnabled",
]);

export interface BrowserTabHost {
  readonly current: () => boolean;
  readonly takeNavigation?: (url: string) => boolean;
  readonly send: (method: string, params: Schema.JsonObject) => Promise<unknown>;
  readonly title: () => Promise<string>;
  readonly url: () => string;
}

export const openBrowserTabRelay = Effect.fn("BrowserTabRelay.open")(function* (
  host: BrowserTabHost,
) {
  const send = (method: string, params: Schema.JsonObject = {}) =>
    Effect.tryPromise({
      try: async () => {
        if (!host.current())
          throw new BrowserProviderError({ message: "Browser control changed." });
        if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
          await host.send(method, {
            type: "mouseMoved",
            button: "none",
            x: params.x ?? 0,
            y: params.y ?? 0,
          });
          if (!host.current())
            throw new BrowserProviderError({ message: "Browser control changed." });
        }
        const result = await host.send(method, params);
        if (!host.current())
          throw new BrowserProviderError({ message: "Browser control changed." });
        return result;
      },
      catch: () => new BrowserProviderError({ message: "Desktop browser command failed." }),
    });
  const readWindow = send("T3.getHostWindow").pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(windowProof)),
  );
  const initial = yield* readWindow;
  const proof = readWindow.pipe(
    Effect.filterOrFail(
      (info) =>
        info.pid === initial.pid &&
        info.window === initial.window &&
        info.started === initial.started &&
        info.targetId === initial.targetId,
      () => new BrowserProviderError({ message: "The browser window changed." }),
    ),
  );
  const secret = SecureRandom.uuidV4Unsafe();
  const path = `/devtools/browser/${secret}`;
  const ws = yield* NodeSocketServer.makeWebSocket({
    host: "127.0.0.1",
    port: 0,
    path,
    maxPayload: 1024 * 1024,
    verifyClient: ({
      req,
    }: {
      req: { headers: { origin?: string | undefined }; url?: string | undefined };
    }) => host.current() && req.headers.origin === undefined && req.url === path,
  });
  if (ws.address._tag !== "InetAddressV4")
    return yield* new BrowserProviderError({ message: "Unexpected relay address." });
  const endpoint = `ws://127.0.0.1:${ws.address.port}${path}`;
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    directory: "/tmp",
    prefix: "t3-browser-",
  });
  const socketPath = `${directory}/host`;
  const broker = yield* NodeSocketServer.make({ path: socketPath });
  const serve = Effect.fn("BrowserTabRelay.serve")(
    function* <E>(socket: Socket.Socket, respond: (text: string) => Effect.Effect<string, E>) {
      const writer = yield* socket.writer;
      const reader = yield* socket.reader;
      const decoder = new TextDecoder();
      return yield* reader.pull.pipe(
        Effect.flatMap((frames) =>
          Effect.forEach(
            frames,
            (frame) =>
              respond(typeof frame === "string" ? frame : decoder.decode(frame)).pipe(
                Effect.flatMap((line) => (line ? writer.write(line) : Effect.void)),
              ),
            { discard: true },
          ),
        ),
        Effect.forever,
      );
    },
    Effect.scoped,
    Effect.exit,
  );
  let connected = false;
  yield* broker
    .run((socket) => {
      if (connected) return Effect.void;
      connected = true;
      let pending = "";
      return serve(
        socket,
        Effect.fn("BrowserTabRelay.respond")(function* (chunk) {
          pending += chunk;
          if (!"proof\n".startsWith(pending))
            return yield* new BrowserProviderError({ message: "Invalid host request." });
          if (pending !== "proof\n") return "";
          pending = "";
          const info = yield* proof;
          return encode({ ...info, listener: process.pid, endpoint, live: true }) + "\n";
        }),
      );
    })
    .pipe(Effect.forkScoped);
  const { targetId } = initial;
  yield* ws
    .run((socket) => {
      let session: string | undefined;
      return serve(
        socket,
        Effect.fn("BrowserTabRelay.respond")(function* (raw) {
          const { id, method, sessionId, params = {} } = yield* decodeCommand(raw);
          const reply = (result: unknown) => encode({ id, sessionId, result });
          const denied = encode({
            id,
            sessionId,
            error: { code: -32601, message: "Command not available on this tab." },
          });
          if (!host.current()) return denied;
          if (sessionId !== undefined) {
            if (sessionId !== session) return denied;
            if (method === "Page.navigate") {
              if (typeof params.url !== "string" || !host.takeNavigation?.(params.url))
                return denied;
              return yield* send(method, { url: params.url }).pipe(
                Effect.map(reply),
                Effect.orElseSucceed(() => denied),
              );
            }
            if (!pageMethods.has(method)) return denied;
            return yield* send(method, params).pipe(
              Effect.map(reply),
              Effect.orElseSucceed(() => denied),
            );
          }
          if (method === "Target.getTargets") {
            const title = yield* Effect.tryPromise({
              try: host.title,
              catch: () => new BrowserProviderError({ message: "Title unavailable." }),
            });
            return reply({
              targetInfos: [
                {
                  targetId,
                  title,
                  type: "page",
                  url: host.url(),
                  attached: true,
                  canAccessOpener: false,
                },
              ],
            });
          }
          if (method === "Browser.getWindowBounds" && params.windowId === initial.window) {
            const { x: left, y: top, width, height } = (yield* proof).bounds;
            return reply({ bounds: { left, top, width, height, windowState: "normal" } });
          }
          if (params.targetId !== targetId) return denied;
          if (method === "Browser.getWindowForTarget")
            return reply({ windowId: (yield* proof).window });
          if (method === "Target.attachToTarget") {
            session = SecureRandom.uuidV4Unsafe();
            return reply({ sessionId: session });
          }
          return denied;
        }),
      );
    })
    .pipe(Effect.forkScoped);
  return { socketPath, pid: initial.pid, windowId: initial.window };
});
