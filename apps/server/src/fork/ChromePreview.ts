import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeEvents from "node:events";
import * as NodeNet from "node:net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as RcRef from "effect/RcRef";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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

class StaleConnection extends Schema.TaggedError<StaleConnection>()("StaleConnection", {}) {}
const isStaleConnection = Schema.is(StaleConnection);

const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => (isStaleConnection(cause) ? cause : new ChromePreviewError({ cause })),
  });

export const makeChromePreview = Effect.fn("makeChromePreview")(function* (command: string) {
  const owner = yield* Effect.scope;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const lock = yield* Semaphore.make(1);
  const random = yield* SecureRandom.SecureRandom;
  const shared = yield* RcRef.make({
    idleTimeToLive: "5 minutes",
    acquire: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({
        directory: "/tmp",
        prefix: "t3-preview-",
      });
      const commands = yield* Queue.unbounded<string>();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const guard = yield* spawner.spawn(
        ChildProcess.make(`${command}-focus`, [], {
          stdin: Stream.fromQueue(commands).pipe(Stream.encodeText),
          stderr: "inherit",
        }),
      );
      const ready = yield* Stream.toPull(guard.stdout.pipe(Stream.decodeText(), Stream.splitLines));
      const session = "preview-" + (yield* random.uuidV4());
      const connection = yield* attempt(() => connect(command, `${directory}/tab`, session));
      yield* Effect.addFinalizer(() =>
        attempt(connection.close).pipe(
          Effect.catch(() => Effect.logWarning("Could not end Chrome preview session")),
        ),
      );
      return { connection, commands, ready, guard };
    }),
  });
  const openChromePreview = Effect.fn("openChromePreview")(function* (
    target: string | undefined,
    onPopup: (id: string) => void,
  ) {
    const token = yield* random.uuidV4();
    const scope = yield* Scope.fork(owner);
    const release = Scope.close(scope, Exit.void);
    const open = Effect.gen(function* () {
      const { connection, commands, ready, guard } = yield* RcRef.get(shared);
      if (!connection.connected() || !(yield* guard.isRunning)) return yield* new StaleConnection();
      yield* Queue.offer(commands, "begin\n");
      const [response] = yield* ready.pipe(Effect.timeout("2 seconds"));
      if (response !== "ready")
        return yield* new ChromePreviewError({ cause: "Focus guard unavailable" });
      const tab = yield* attempt(() =>
        connection.open(target, token, () => Queue.offerUnsafe(commands, "popup\n"), onPopup),
      ).pipe(Effect.ensuring(Queue.offer(commands, "end\n")));
      yield* Effect.addFinalizer(() => Effect.promise(tab.close));
      return { ...tab, close: () => runPromise(release) };
    }).pipe(
      Scope.provide(scope),
      Effect.onError(() => RcRef.invalidate(shared)),
    );
    return yield* open.pipe(
      lock.withPermits(1),
      Effect.onError(() => release),
    );
  });
  return (target: string | undefined, onPopup: (id: string) => void) =>
    openChromePreview(target, onPopup).pipe(Effect.retry({ times: 1, while: isStaleConnection }));
});

async function connect(command: string, path: string, session: string) {
  const [{ Client }, { StdioClientTransport }, { openChromeRelay }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("./ChromeRelay.ts"),
  ]);
  const client = new Client({ name: "t3-preview", version: "1" });
  const call = async (name: string, args: object = {}) => {
    const reply = await client.callTool({ name, arguments: { ...args, session } }, undefined, {
      timeout: name === "browser_prepare" ? 150_000 : 12_000,
    });
    const data = reply.structuredContent as Record<string, unknown> | undefined;
    if (reply.isError || !data || data.refusal) {
      const refusal = data?.refusal;
      const code =
        refusal && typeof refusal === "object" && "code" in refusal ? refusal.code : undefined;
      if (
        name === "get_browser_state" &&
        "refresh_target_id" in args &&
        (code === "browser_binding_stale" || code === "browser_wrong_target_refused")
      )
        throw new StaleConnection();
      throw new Error(
        `Chrome preview failed: ${name}${typeof code === "string" ? ": " + code : ""}`,
      );
    }
    return data;
  };
  try {
    await client.connect(
      new StdioClientTransport({
        command,
        args: ["mcp", "--direct", "--legacy-mcp", "--grant", "existing-profile"],
        env: {
          DO_NOT_TRACK: "1",
          CUA_TELEMETRY: "0",
          T3_CHROME_SESSION: session,
          T3_CHROME_SOCKET: path,
        },
      }),
    );
  } catch (error) {
    await client.close();
    throw error;
  }
  const close = async () => {
    try {
      if (client.transport) await call("end_session");
    } finally {
      await client.close();
    }
  };
  let window: { pid: number; window_id: number; refresh_target_id?: string } | undefined;
  const open = async (
    target: string | undefined,
    token: string,
    onWindowOpen: () => void,
    onPopup: (id: string) => void,
  ) => {
    if (!window) {
      const findWindow = async (on_screen_only = true) => {
        const { windows } = await call("list_windows", { on_screen_only });
        if (!Array.isArray(windows)) throw new Error("Cannot list browser windows");
        return windows.find(
          (w) =>
            w.app_name === "Google Chrome" &&
            w.layer === 0 &&
            w.kind !== "window_sharing_indicator",
        );
      };
      let chrome = (await findWindow()) ?? (await findWindow(false));
      if (!chrome) {
        await call("launch_app", { bundle_id: "com.google.Chrome" });
        for (let attempt = 0; attempt < 30 && !chrome; attempt++) {
          await Effect.runPromise(Effect.sleep("200 millis"));
          chrome = await findWindow();
        }
      }
      if (!chrome) throw new Error("No Chrome window available");
      const { pid, window_id } = chrome;
      const prepared = await call("browser_prepare", {
        pid,
        window_id,
        strategy: { kind: "existing_profile" },
        delivery_mode: "foreground",
      });
      if (!prepared.prepared || prepared.prepared_pid !== pid)
        throw new Error("Chrome connection unavailable");
      window = { pid, window_id };
    }
    const { target_id, tabs, binding_quality } = await call("get_browser_state", window);
    const anchor = Array.isArray(tabs) && (tabs.find((t) => t.active) ?? tabs[0]);
    if (binding_quality !== "exact" || typeof target_id !== "string" || !anchor?.tab_id) {
      if (window.refresh_target_id) throw new StaleConnection();
      throw new Error("Chrome window not identified");
    }
    window.refresh_target_id = target_id;
    const listener = NodeNet.createServer();
    let stream: NodeNet.Socket | undefined;
    try {
      listener.listen(path);
      await NodeEvents.EventEmitter.once(listener, "listening");
      listener.once("connection", (socket) => {
        stream = socket;
        socket.on("error", () => socket.destroy());
        socket.write((target ?? "") + "\n");
        listener.close();
      });
      const { result } = await call("browser_cdp", {
        target_id,
        tab_id: anchor.tab_id,
        delivery_mode: "background",
        method: "T3.openPreview",
        params: {},
      });
      if (
        !stream ||
        !result ||
        typeof result !== "object" ||
        !("targetId" in result) ||
        typeof result.targetId !== "string"
      )
        throw new Error("Chrome tab not connected");
      const targetId = result.targetId;
      const relay = await openChromeRelay(stream, targetId, token, onWindowOpen, onPopup);
      return { ...relay, targetId, resumed: targetId === target };
    } catch (error) {
      stream?.destroy();
      throw error;
    } finally {
      if (listener.listening) listener.close();
    }
  };
  return { open, close, connected: () => client.transport !== undefined };
}
