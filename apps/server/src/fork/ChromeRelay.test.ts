import { once } from "node:events";
import { Duplex } from "node:stream";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { openChromeRelay } from "./ChromeRelay";

it("rewrites downloads onto the page wire and closes when the wire ends", async () => {
  const commands: unknown[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      const command = JSON.parse(chunk.toString());
      commands.push(command);
      this.push(JSON.stringify({ id: command.id, result: {} }) + "
");
      callback();
    },
  });
  const relay = await openChromeRelay(stream, "tab");
  try {
    const socket = new WebSocket(relay.endpoint);
    await once(socket, "open");
    const reply = once(socket, "message");
    socket.send(JSON.stringify({ id: 42, method: "Browser.setDownloadBehavior", params: { behavior: "deny" } }));
    const [message] = await reply;
    expect(JSON.parse(message.toString())).toEqual({ id: 42, result: {} });
    expect(commands).toEqual([{ id: 1, method: "Page.setDownloadBehavior", params: { behavior: "deny" } }]);
    const closed = once(socket, "close");
    stream.push(null);
    await closed;
  } finally {
    await relay.close();
    stream.destroy();
  }
});
