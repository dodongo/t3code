import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import { expect, it } from "vite-plus/test";
import { WebSocket } from "ws";
import { openChromeRelay } from "./ChromeRelay.ts";

it.each([true, false])(
  "isolates the page and only closes its target on explicit close (%s)",
  { tags: ["real"] },
  async (explicit) => {
    const server = NodeNet.createServer().listen(0, "127.0.0.1");
    await NodeEvents.EventEmitter.once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    const connected = NodeEvents.EventEmitter.once(server, "connection");
    const peer = NodeNet.connect(address.port, "127.0.0.1");
    const [stream] = await connected;
    server.close();
    const popup = Promise.withResolvers<string>();
    const events: string[] = [];
    const relay = await openChromeRelay(
      stream,
      "tab",
      "test",
      () => events.push("window"),
      (target) => {
        events.push(target);
        popup.resolve(target);
      },
    );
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
      if (explicit) {
        const metrics = NodeEvents.EventEmitter.once(peer, "data");
        socket.send(
          JSON.stringify({
            id: 44,
            sessionId: "t3-preview-page",
            method: "Emulation.setDeviceMetricsOverride",
            params: { width: 1280, height: 800, deviceScaleFactor: 1 },
          }),
        );
        const request = JSON.parse((await metrics)[0].toString());
        expect(request.params).toEqual({ width: 1280, height: 800, deviceScaleFactor: 0 });
        peer.write(JSON.stringify({ id: request.id, result: {} }) + "\n");
      }
      const closed = NodeEvents.EventEmitter.once(socket, "close");
      peer.write('{"method":"Page.loadEventFired","params":{}}\n');
      peer.write('{"method":"Page.windowOpen","params":{}}\n');
      peer.write('{"popups":["child"]}\n');
      expect(await popup.promise).toBe("child");
      expect(events).toEqual(["window", "child"]);
      if (explicit) {
        const data = NodeEvents.EventEmitter.once(peer, "data");
        const closing = relay.close().then(() => stream.destroyed);
        expect(JSON.parse((await data)[0].toString())).toEqual({ close: true });
        expect(await closing).toBe(true);
      } else {
        peer.write('{"method":"Page.loadEventFired","sessionId":"other"}\n');
      }
      await closed;
      if (!explicit) expect(peer.bytesRead).toBe(0);
    } finally {
      await relay.close();
      peer.destroy();
      stream.destroy();
    }
  },
);
