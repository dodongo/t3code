import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { createCdpRelayConnection } from "../../../desktop/src/preview/CdpRelay";

export async function openChromeRelay(stream: Duplex, targetId: string): Promise<{
  endpoint: string;
  close: () => Promise<void>;
}> {
  const path = "/devtools/browser/" + randomUUID();
  const limit = 32 * 1024 * 1024;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let id = 0;
  let client: WebSocket | undefined;
  let claimed = false;
  let closing: Promise<void> | undefined;
  const server = new WebSocketServer({
    host: "127.0.0.1", port: 0, path, maxPayload: limit,
    verifyClient: ({ req }) => !claimed && req.url === path && req.headers.origin === undefined,
  });
  const close = () => {
    closing ??= new Promise<void>((resolve) => {
      stream.off("data", onData);
      stream.off("end", onLoss);
      stream.off("close", onLoss);
      stream.off("error", onLoss);
      for (const { reject } of pending.values()) reject(new Error("Chrome relay closed"));
      pending.clear();
      client?.terminate();
      server.close(() => resolve());
    });
    return closing;
  };
  const onLoss = () => { void close(); };
  const decoder = new StringDecoder("utf8");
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
      let message: { id?: number; error?: string; result?: unknown; method?: string; params?: unknown; sessionId?: unknown };
      try { message = JSON.parse(line); } catch { return onLoss(); }
      if (!message || typeof message !== "object" || message.sessionId !== undefined) return onLoss();
      if (typeof message.id === "number") {
        const response = pending.get(message.id);
        pending.delete(message.id);
        if (typeof message.error === "string") response?.reject(new Error(message.error));
        else response?.resolve(message.result ?? {});
      } else if (typeof message.method === "string" && !message.method.startsWith("Target.")) {
        relay?.event(message.method, message.params, undefined);
      }
    }
  };
  stream.on("data", onData).on("end", onLoss).on("close", onLoss).on("error", onLoss);
  server.on("connection", (socket) => {
    if (claimed || closing) return socket.terminate();
    claimed = true;
    client = socket;
    const send = (method: string, params: Record<string, unknown>) => new Promise<unknown>((resolve, reject) => {
      if (closing || stream.destroyed || stream.writableLength > limit || pending.size >= 1024) {
        reject(new Error("Chrome relay unavailable"));
        return;
      }
      const requestId = ++id;
      const line = JSON.stringify({ id: requestId, method, params }) + "\n";
      pending.set(requestId, { resolve, reject });
      stream.write(line, (error) => { if (error) onLoss(); });
    });
    relay = createCdpRelayConnection({
      send: async (method, params, sessionId, _owner, received) => {
        if (sessionId !== undefined) throw new Error("Child targets are not supported");
        if (method === "Target.setAutoAttach") return {};
        if (/^(?:Browser|Target|SystemInfo)\./.test(method)) throw new Error("Only page commands are supported");
        const result = await send(method, params);
        received?.();
        return result;
      },
      targetId: async () => targetId,
      url: () => "about:blank",
      title: () => "",
      userAgent: () => "Mozilla/5.0 Chrome/ Safari/537.36",
      setDownloadDirectory: () => {},
      receivesScreencast: () => true,
      ackScreencastFrame: () => {},
    }, (message) => {
      if (socket.bufferedAmount > limit) onLoss();
      else if (socket.readyState === WebSocket.OPEN) socket.send(message);
    }, onLoss);
    socket.on("message", (message) => relay?.receive(message.toString()));
    socket.on("close", onLoss).on("error", onLoss);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve).once("error", reject).once("close", () => reject(new Error("Chrome relay closed")));
    });
    server.on("error", onLoss);
    const address = server.address();
    if (closing || !address || typeof address === "string" || stream.destroyed || stream.readableEnded || stream.writableEnded) {
      throw new Error("Chrome relay unavailable");
    }
    return { endpoint: "ws://127.0.0.1:" + address.port + path, close };
  } catch (error) {
    await close();
    throw error;
  }
}
