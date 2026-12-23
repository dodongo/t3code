import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

class ChromePreviewError extends Schema.TaggedError<ChromePreviewError>()("ChromePreviewError", {
  cause: Schema.Defect(),
}) {}

export const chromeHelper = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const helper = path.join(
    path.dirname(yield* HostProcess.ExecutablePath),
    "../Resources/t3-chrome",
  );
  const preference = path.join(yield* HostProcess.HomeDirectory, ".config/agents/chrome-attach");
  if (
    (yield* fs.exists(helper)) &&
    (yield* fs.exists(preference)) &&
    (yield* fs.readFileString(preference)).trim() === "foreground"
  )
    return helper;
}).pipe(Effect.orElseSucceed(() => undefined));

export const openChromePreview = Effect.fn("openChromePreview")(function* (
  command: string,
  target: string | undefined,
  onPopup: (id: string) => void,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "t3-preview-" });
  const random = yield* SecureRandom.SecureRandom;
  const session = "preview-" + (yield* random.uuidV4());
  const token = yield* random.uuidV4();
  return yield* Effect.tryPromise({
    try: () => connect(command, directory, session, token, target, onPopup),
    catch: (cause) => new ChromePreviewError({ cause }),
  });
}, Effect.scoped);

async function connect(
  command: string,
  directory: string,
  session: string,
  token: string,
  target: string | undefined,
  onPopup: (id: string) => void,
) {
  const [{ Client }, { StdioClientTransport }, { openChromeRelay }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("./ChromeRelay.ts"),
  ]);
  const client = new Client({ name: "t3-preview", version: "1" });
  const path = `${directory}/tab`;
  const listener = NodeNet.createServer();
  let stream: NodeNet.Socket | undefined;
  let relay: Awaited<ReturnType<typeof openChromeRelay>> | undefined;
  let closing: Promise<void> | undefined;
  const call = async (name: string, args: object = {}) => {
    const reply = await client.callTool({ name, arguments: { ...args, session } }, undefined, {
      timeout: name === "browser_prepare" ? 150_000 : 12_000,
    });
    const data = reply.structuredContent as Record<string, unknown> | undefined;
    if (reply.isError || !data || data.refusal) throw new Error(`Chrome preview failed: ${name}`);
    return data;
  };
  const close = () =>
    (closing ??= (async () => {
      try {
        await relay?.close();
        if (stream && !stream.destroyed) {
          stream.setTimeout(3000, () => stream?.destroy());
          stream.end();
          await NodeEvents.EventEmitter.once(stream, "close");
        }
        if (client.transport) await call("end_session");
      } finally {
        stream?.destroy();
        await client.close();
      }
    })());
  try {
    listener.listen(path);
    await NodeEvents.EventEmitter.once(listener, "listening");
    const connected = Promise.withResolvers<NodeNet.Socket>();
    listener.once("connection", (socket) => {
      connected.resolve(socket);
      stream = socket;
      socket.on("error", () => socket.destroy());
      listener.close();
    });
    await client.connect(
      new StdioClientTransport({
        command,
        args: ["mcp", "--direct", "--legacy-mcp", "--grant", "existing-profile"],
        env: {
          DO_NOT_TRACK: "1",
          CUA_TELEMETRY: "0",
          T3_CHROME_SESSION: session,
          T3_CHROME_SOCKET: path,
          T3_CHROME_TARGET: target ?? "",
        },
      }),
    );
    const visibleWindows = async () => {
      const { windows } = await call("list_windows", { on_screen_only: true });
      if (!Array.isArray(windows)) throw new Error("Cannot list browser windows");
      return windows.filter((w) => w.layer === 0 && w.kind !== "window_sharing_indicator");
    };
    const before = await visibleWindows();
    const front = before[0];
    const restore = async () => {
      if (front?.app_name.startsWith("T3 Code")) {
        for (let attempt = 0; attempt < 6; attempt++) {
          const current = (await visibleWindows())[0];
          if (current?.app_name === "Google Chrome") {
            await call("bring_to_front", { pid: front.pid, window_id: front.window_id });
            break;
          }
          if (current?.window_id !== front.window_id) break;
          await Effect.runPromise(Effect.sleep("80 millis"));
        }
      }
    };
    const frame = Promise.withResolvers<void>();
    let targetId: string;
    try {
      let window = before.find((w) => w.app_name === "Google Chrome");
      if (!window) {
        await call("launch_app", { bundle_id: "com.google.Chrome" });
        for (let attempt = 0; attempt < 30 && !window; attempt++) {
          await Effect.runPromise(Effect.sleep("200 millis"));
          window = (await visibleWindows()).find((w) => w.app_name === "Google Chrome");
        }
      }
      if (!window) throw new Error("No Chrome window available");
      const { pid, window_id } = window;
      const prepared = await call("browser_prepare", {
        pid,
        window_id,
        strategy: { kind: "existing_profile" },
        delivery_mode: "foreground",
      });
      if (!prepared.prepared || prepared.prepared_pid !== pid)
        throw new Error("Chrome connection unavailable");
      const { target_id, tabs, binding_quality } = await call("get_browser_state", {
        pid,
        window_id,
      });
      const anchor = Array.isArray(tabs) && (tabs.find((t) => t.active) ?? tabs[0]);
      if (binding_quality !== "exact" || !anchor?.tab_id)
        throw new Error("Chrome window not identified");
      const { result } = await call("browser_cdp", {
        target_id,
        tab_id: anchor.tab_id,
        delivery_mode: "background",
        method: "T3.openPreview",
        params: {},
      });
      if (
        !result ||
        typeof result !== "object" ||
        !("targetId" in result) ||
        typeof result.targetId !== "string"
      )
        throw new Error("Chrome tab not connected");
      const socket = await Promise.race([
        connected.promise,
        Effect.runPromise(Effect.sleep("2 seconds")),
      ]);
      if (!socket) throw new Error("Chrome stream not connected");
      targetId = result.targetId;
      relay = await openChromeRelay(
        socket,
        targetId,
        token,
        () => frame.resolve(),
        (id) => {
          onPopup(id);
          void restore().catch(() => {
            if (!closing)
              Effect.runFork(Effect.logWarning("Could not restore T3 focus after Chrome popup"));
          });
        },
      );
    } catch (error) {
      await restore();
      throw error;
    }
    const restored = Promise.race([frame.promise, Effect.runPromise(Effect.sleep("2 seconds"))])
      .then(() => Effect.runPromise(Effect.sleep("300 millis")))
      .then(restore)
      .catch(() => {
        if (!closing)
          Effect.runFork(Effect.logWarning("Could not restore T3 focus after Chrome attachment"));
      });
    return {
      endpoint: relay.endpoint,
      targetId,
      resumed: targetId === target,
      disconnected: relay.disconnected,
      close: async () => {
        frame.resolve();
        await restored;
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  } finally {
    if (listener.listening) listener.close();
  }
}
