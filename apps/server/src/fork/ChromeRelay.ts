import * as NodeStringDecoder from "node:string_decoder";
import type * as NodeNet from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { createCdpRelayConnection } from "../../../desktop/src/preview/CdpRelay.ts";

export async function openChromeRelay(
  stream: NodeNet.Socket,
  targetId: string,
  token: string,
  onWindowOpen: () => void,
  onPopup: (target: string) => void,
): Promise<{
  endpoint: string;
  close: () => Promise<void>;
  disconnected: Promise<void>;
}> {
  const path = "/devtools/browser/" + token;
  const limit = 32 * 1024 * 1024;
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  let id = 0;
  let client: WebSocket | undefined;
  let claimed = false;
  let closing: Promise<void> | undefined;
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path,
    maxPayload: limit,
    verifyClient: ({ req }: Parameters<WebSocket.VerifyClientCallbackSync>[0]) =>
      !claimed && req.url === path && req.headers.origin === undefined,
  });
  const disconnected = Promise.withResolvers<void>();
  const close = (explicit = true) => {
    disconnected.resolve();
    if (closing) return closing;
    const finished = Promise.withResolvers<void>();
    closing = finished.promise;
    const drained = new Promise<void>((resolve) => {
      if (stream.closed) return resolve();
      stream.setTimeout(3000, () => stream.destroy());
      stream.once("close", () => resolve());
    });
    stream.off("data", onData);
    stream.off("end", onLoss);
    stream.off("close", onLoss);
    stream.off("error", onLoss);
    for (const { reject } of pending.values()) reject(new Error("Chrome relay closed"));
    pending.clear();
    client?.terminate();
    if (explicit && !stream.destroyed) stream.write('{"close":true}\n');
    stream.end();
    server.close(() => finished.resolve(drained));
    return closing;
  };
  const onLoss = () => {
    void close(false);
  };
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let buffer = "";
  let relay: ReturnType<typeof createCdpRelayConnection> | undefined;
  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    while (!closing) {
      const end = buffer.indexOf("\n");
      if (end < 0) {
        if (buffer.length > limit) onLoss();
        return;
      }
      if (end > limit) return onLoss();
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message: {
        id?: number;
        error?: string;
        result?: unknown;
        method?: string;
        params?: unknown;
        sessionId?: unknown;
        popups?: unknown;
      };
      try {
        message = JSON.parse(line);
      } catch {
        return onLoss();
      }
      if (!message || typeof message !== "object" || message.sessionId !== undefined)
        return onLoss();
      if (Array.isArray(message.popups)) {
        for (const id of message.popups) if (typeof id === "string") onPopup(id);
      } else if (typeof message.id === "number") {
        const response = pending.get(message.id);
        pending.delete(message.id);
        if (typeof message.error === "string") response?.reject(new Error(message.error));
        else response?.resolve(message.result ?? {});
      } else if (typeof message.method === "string" && !message.method.startsWith("Target.")) {
        if (message.method === "Page.windowOpen") onWindowOpen();
        relay?.event(message.method, message.params, undefined);
      }
    }
  };
  stream.on("data", onData).on("end", onLoss).on("close", onLoss).on("error", onLoss);
  server.on("connection", (socket) => {
    if (claimed || closing) return socket.terminate();
    claimed = true;
    client = socket;
    const send = (method: string, params: Record<string, unknown>, received?: () => void) =>
      new Promise<unknown>((resolve, reject) => {
        if (closing || stream.destroyed || stream.writableLength > limit || pending.size >= 1024) {
          reject(new Error("Chrome relay unavailable"));
          return;
        }
        const requestId = ++id;
        const line = JSON.stringify({ id: requestId, method, params }) + "\n";
        pending.set(requestId, {
          resolve: (value) => {
            received?.();
            resolve(value);
          },
          reject,
        });
        stream.write(line, (error) => {
          if (error) onLoss();
        });
      });
    const viewers = new Set<string | undefined>();
    relay = createCdpRelayConnection(
      {
        send: async (method, params, sessionId, owner, received) => {
          if (sessionId !== undefined) throw new Error("Child targets are not supported");
          if (method === "Target.setAutoAttach") return {};
          if (/^(?:Browser|Target|SystemInfo)\./.test(method))
            throw new Error("Only page commands are supported");
          if (method === "Emulation.setDeviceMetricsOverride" && owner === undefined)
            return send(method, { ...params, deviceScaleFactor: 0 }, received);
          if (method === "Page.startScreencast") viewers.add(owner);
          if (method === "Page.stopScreencast") viewers.delete(owner);
          return send(method, params, received);
        },
        targetId: async () => targetId,
        url: () => "about:blank",
        title: () => "",
        userAgent: () => "Mozilla/5.0 Chrome/ Safari/537.36",
        setDownloadDirectory: () => {},
        receivesScreencast: (owner) => viewers.has(owner),
        ackScreencastFrame: (sessionId) => {
          void send("Page.screencastFrameAck", { sessionId }).catch(onLoss);
        },
      },
      (message) => {
        if (socket.bufferedAmount > limit) onLoss();
        else if (socket.readyState === WebSocket.OPEN) socket.send(message);
      },
      onLoss,
    );
    socket.on("message", (message) => relay?.receive(message.toString()));
    socket.on("close", onLoss).on("error", onLoss);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server
        .once("listening", resolve)
        .once("error", reject)
        .once("close", () => reject(new Error("Chrome relay closed")));
    });
    server.on("error", onLoss);
    const address = server.address();
    if (
      closing ||
      !address ||
      typeof address === "string" ||
      stream.destroyed ||
      stream.readableEnded ||
      stream.writableEnded
    ) {
      throw new Error("Chrome relay unavailable");
    }
    return {
      endpoint: "ws://127.0.0.1:" + address.port + path,
      close,
      disconnected: disconnected.promise,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
