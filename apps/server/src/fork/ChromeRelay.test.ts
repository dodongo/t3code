import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import { expect, it } from "vite-plus/test";
import { WebSocket } from "ws";
import { openChromeRelay } from "./ChromeRelay.ts";

it("limits the page wire to a single local client and tears down on disconnect", async () => {
  const server = NodeNet.createServer().listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const connected = NodeEvents.EventEmitter.once(server, "connection");
  const peer = NodeNet.connect(address.port, "127.0.0.1");
  const [stream] = await connected;
  server.close();
  const relay = await openChromeRelay(stream, "tab", "test");
  try {
    const external = new WebSocket(relay.endpoint, { origin: "https://example.org" });
    await NodeEvents.EventEmitter.once(external, "error");
    const socket = new WebSocket(relay.endpoint);
    await NodeEvents.EventEmitter.once(socket, "open");
    const second = new WebSocket(relay.endpoint);
    await NodeEvents.EventEmitter.once(second, "error");
    const reply = NodeEvents.EventEmitter.once(socket, "message");
    socket.send(
      JSON.stringify({ id: 42, method: "Target.closeTarget", params: { targetId: "other" } }),
    );
    const [message] = await reply;
    expect(JSON.parse(message.toString()).error).toBeDefined();
    const attached = NodeEvents.EventEmitter.once(socket, "message");
    socket.send(
      JSON.stringify({
        id: 43,
        method: "Target.setAutoAttach",
        params: { autoAttach: true, flatten: true },
      }),
    );
    await attached;
    const closed = NodeEvents.EventEmitter.once(socket, "close");
    peer.end('{"method":"Page.loadEventFired","sessionId":"other"}\n');
    await closed;
    expect(peer.bytesRead).toBe(0);
  } finally {
    await relay.close();
    peer.destroy();
    stream.destroy();
  }
});
