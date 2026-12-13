import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import * as NodeNet from "node:net";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import { vi } from "vite-plus/test";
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

const readVoiceHtml = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(
    NodeURL.fileURLToPath(new URL("../../../web/public/voice.html", import.meta.url)),
  );
}).pipe(Effect.provide(NodeFileSystem.layer));

function openVoicePage(voiceHtml: string) {
  const elements = new Map(
    Array.from(voiceHtml.matchAll(/\bid="([^"]+)"/g), ([, id]) => [
      id,
      {
        onclick: undefined as (() => void | Promise<void>) | undefined,
        attributes: new Map<string, string>(),
        setAttribute(name: string, value: string) {
          this.attributes.set(name, value);
        },
        removeAttribute(name: string) {
          this.attributes.delete(name);
        },
        parentElement: { classList: { toggle: vi.fn() } },
        classList: { toggle: vi.fn() },
        textContent: "",
        hidden: false,
      },
    ]),
  );
  const element = (id: string) => {
    const found = elements.get(id);
    if (!found) throw new Error(`No voice element #${id}`);
    return found;
  };
  const captureScript = voiceHtml.match(
    /<script type="text\/plain" id="capture">([\s\S]*?)<\/script>/,
  )?.[1];
  if (!captureScript) throw new Error("Voice capture worklet is missing");
  element("capture").textContent = captureScript;
  const document = Object.assign(new EventTarget(), { getElementById: element, hidden: false });
  const window = new EventTarget();
  const sockets: TestSocket[] = [];
  class TestSocket {
    static readonly OPEN = 1;
    readonly readyState = TestSocket.OPEN;
    readonly bufferedAmount = 0;
    readonly sent: Array<{ type: string; audio?: string }> = [];
    readonly close = vi.fn();
    onclose?: () => void;
    onmessage?: (event: { data: Uint8Array }) => void;
    readonly protocols: string[];
    constructor(_url: string, protocols: string[]) {
      this.protocols = protocols;
      sockets.push(this);
    }
    send(bytes: Uint8Array) {
      this.sent.push(JSON.parse(new TextDecoder().decode(bytes)));
    }
    receive(message: Record<string, unknown>) {
      this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(message) + "\n") });
    }
    ready(resumeToken: string) {
      this.receive({
        type: "ready",
        title: "Voice test",
        realtime: true,
        astraVoice: true,
        threadVoice: true,
        heartbeat: true,
        resumeToken,
      });
      expect(this.sent.at(-1)).toEqual({ type: "ping" });
      this.receive({ type: "pong" });
    }
    pcm() {
      return this.sent.filter(({ type }) => type === "pcm").map(({ audio }) => audio);
    }
  }
  const connect = vi.fn();
  const disconnect = vi.fn();
  const worklets: TestWorklet[] = [];
  const constructWorklet = vi.fn();
  class TestWorklet {
    readonly connect = connect;
    readonly disconnect = disconnect;
    readonly port = {
      close: vi.fn(),
      onmessage: undefined as ((event: { data: ArrayBuffer }) => void) | undefined,
      postMessage: vi.fn(),
    };
    constructor() {
      constructWorklet();
      worklets.push(this);
    }
  }
  const tracks: Array<{ enabled: boolean; stop: ReturnType<typeof vi.fn> }> = [];
  const getUserMedia = vi.fn(async () => {
    const track = { enabled: true, stop: vi.fn() };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  });
  const sources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> = [];
  class TestAudioContext {
    readonly state = "running";
    readonly sampleRate = 48000;
    readonly currentTime = 0;
    readonly destination = {};
    readonly audioWorklet = { addModule: vi.fn() };
    readonly resume = vi.fn();
    readonly close = vi.fn(async () => {});
    createBiquadFilter() {
      return { frequency: { value: 0 }, Q: { value: 0 }, connect, disconnect };
    }
    createMediaStreamSource() {
      return { connect };
    }
    createAnalyser() {
      return { connect };
    }
    createBuffer(_channels: number, length: number, sampleRate: number) {
      const samples = new Float32Array(length);
      return { getChannelData: () => samples, duration: length / sampleRate };
    }
    createBufferSource() {
      const source = { connect, disconnect, start: vi.fn(), stop: vi.fn() };
      sources.push(source);
      return source;
    }
  }
  const location = new URL(`https://localhost/#${"a".repeat(43)}`);
  const sandbox = {
    document,
    window,
    location,
    history: { replaceState: vi.fn() },
    navigator: { mediaDevices: { getUserMedia } },
    WebSocket: TestSocket,
    AudioContext: TestAudioContext,
    AudioWorkletNode: TestWorklet,
    Blob,
    URL,
    TextEncoder,
    TextDecoder,
    btoa,
    atob,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance,
    matchMedia: () => ({ matches: true }),
    cancelAnimationFrame: vi.fn(),
  };
  const scripts = Array.from(
    voiceHtml.matchAll(/<script>([\s\S]*?)<\/script>/g),
    ([, script]) => script,
  );
  NodeVM.runInNewContext(scripts.join("\n"), sandbox, { filename: "voice.html" });
  document.dispatchEvent(new Event("DOMContentLoaded"));
  return { element, sockets, document, tracks, worklets, sources, constructWorklet };
}

it.effect(
  "switches microphone input without stopping replies or work, and discards queued capture",
  () =>
    Effect.gen(function* () {
      const voiceHtml = yield* readVoiceHtml;
      yield* Effect.promise(async () => {
        vi.useFakeTimers();
        try {
          const { element, sockets, tracks, sources, worklets } = openVoicePage(voiceHtml);
          const socket = sockets[0]!;
          socket.ready("b".repeat(43));
          await element("mic").onclick?.();

          const mode = element("voice-mode");
          expect(mode.hidden).toBe(false);
          expect(mode.attributes.get("aria-pressed")).toBe("true");
          const track = tracks[0]!;
          const initialCapture = worklets[0]!;
          const pcm = new Uint8Array(2560).fill(42);
          const speech = Buffer.from(pcm).toString("base64");
          const silence = Buffer.alloc(2560).toString("base64");
          const deliverCapture = initialCapture.port.onmessage;
          expect(deliverCapture).toBeTypeOf("function");
          const lateCapture = () => deliverCapture?.({ data: pcm.buffer });
          expect(track.enabled).toBe(true);
          lateCapture();
          expect(socket.pcm()).toEqual([speech]);

          socket.receive({ type: "pcm", audio: speech });
          const activeReply = sources.at(-1)!;
          expect(activeReply.start).toHaveBeenCalledOnce();

          await mode.onclick?.();
          expect(mode.attributes.get("aria-pressed")).toBe("false");
          expect(element("voice-mode-state").textContent).toContain("One-way");
          expect(track.enabled).toBe(false);
          expect(initialCapture.port.close).toHaveBeenCalledOnce();
          lateCapture();
          await vi.advanceTimersByTimeAsync(160);
          expect(socket.pcm()).toEqual([speech, silence, silence]);
          expect(activeReply.stop).not.toHaveBeenCalled();

          socket.receive({ type: "notice", text: "The task is complete." });
          expect(element("notice").textContent).toBe("The task is complete.");
          socket.receive({ type: "pcm", audio: speech });
          expect(sources).toHaveLength(2);
          expect(sources.at(-1)?.start).toHaveBeenCalledOnce();

          await mode.onclick?.();
          expect(element("voice-mode-state").textContent).toContain("Two-way");
          expect(mode.attributes.get("aria-pressed")).toBe("true");
          expect(track.enabled).toBe(true);
          lateCapture();
          await vi.advanceTimersByTimeAsync(160);
          expect(socket.pcm()).toEqual([speech, silence, silence]);
          worklets[1]?.port.onmessage?.({ data: pcm.buffer });
          expect(socket.pcm()).toEqual([speech, silence, silence, speech]);
          expect(socket.sent.filter(({ type }) => type !== "pcm")).toEqual([
            { type: "ping" },
            { type: "start-realtime", threadVoice: true },
          ]);

          await mode.onclick?.();
          await element("mic").onclick?.();
          const sentAfterStop = socket.sent.length;
          expect(socket.sent.at(-1)).toEqual({ type: "stop" });
          expect(track.stop).toHaveBeenCalledOnce();
          expect(mode.hidden).toBe(true);
          await vi.advanceTimersByTimeAsync(160);
          expect(socket.sent).toHaveLength(sentAfterStop);
        } finally {
          vi.useRealTimers();
        }
      });
    }),
);

it.effect("keeps a failed capture setup local and allows Start to retry", () =>
  Effect.gen(function* () {
    const voiceHtml = yield* readVoiceHtml;
    yield* Effect.promise(async () => {
      vi.useFakeTimers();
      try {
        const { element, sockets, tracks, constructWorklet } = openVoicePage(voiceHtml);
        const socket = sockets[0]!;
        socket.ready("b".repeat(43));
        constructWorklet.mockImplementationOnce(() => {
          throw new Error("Capture unavailable");
        });
        await element("mic").onclick?.();
        expect(tracks[0]?.stop).toHaveBeenCalledOnce();
        expect(socket.sent.map(({ type }) => type)).toEqual(["ping"]);
        await element("mic").onclick?.();
        expect(socket.sent.map(({ type }) => type)).toEqual(["ping", "start-realtime"]);
        expect(tracks[1]?.enabled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  }),
);

it.effect("flushes a partial utterance then slows one-way silence until unmuted", () =>
  Effect.gen(function* () {
    const voiceHtml = yield* readVoiceHtml;
    yield* Effect.promise(async () => {
      vi.useFakeTimers();
      try {
        const { element, sockets } = openVoicePage(voiceHtml);
        const socket = sockets[0]!;
        socket.ready("b".repeat(43));
        await element("mic").onclick?.();
        await element("voice-mode").onclick?.();
        await vi.advanceTimersByTimeAsync(800);
        expect(socket.pcm()).toHaveLength(10);
        await vi.advanceTimersByTimeAsync(1000);
        expect(socket.pcm()).toHaveLength(12);
        expect(new Set(socket.pcm())).toEqual(new Set([Buffer.alloc(2560).toString("base64")]));
        await element("voice-mode").onclick?.();
        await vi.advanceTimersByTimeAsync(500);
        expect(socket.pcm()).toHaveLength(12);
      } finally {
        vi.useRealTimers();
      }
    });
  }),
);

it.effect("preserves one-way through foreground retry and a background pause", () =>
  Effect.gen(function* () {
    const voiceHtml = yield* readVoiceHtml;
    yield* Effect.promise(async () => {
      vi.useFakeTimers();
      try {
        const { element, sockets, tracks, document, worklets } = openVoicePage(voiceHtml);
        const initial = sockets[0]!;
        initial.ready("b".repeat(43));
        await element("mic").onclick?.();
        initial.onclose?.();
        const mode = element("voice-mode");
        await mode.onclick?.();
        expect(element("notice").textContent).toContain("Your microphone will stay off");
        await vi.advanceTimersByTimeAsync(250);
        const resumed = sockets[1]!;
        expect(resumed.protocols).toEqual(["voice-v1", "b".repeat(43)]);
        resumed.onclose?.();
        await vi.advanceTimersByTimeAsync(500);
        const retried = sockets[2]!;
        retried.ready("c".repeat(43));
        expect(tracks[0]?.enabled).toBe(false);
        expect(worklets).toHaveLength(1);
        expect(mode.attributes.get("aria-pressed")).toBe("false");
        await vi.advanceTimersByTimeAsync(80);
        expect(retried.pcm()).toEqual([Buffer.alloc(2560).toString("base64")]);

        document.hidden = true;
        document.dispatchEvent(new Event("visibilitychange"));
        expect(tracks[0]?.stop).toHaveBeenCalledOnce();
        expect(mode.hidden).toBe(true);
        await vi.advanceTimersByTimeAsync(160);
        expect(retried.pcm()).toHaveLength(1);
        document.hidden = false;
        document.dispatchEvent(new Event("visibilitychange"));
        const foreground = sockets[3]!;
        expect(foreground.protocols).toEqual(["voice-v1", "c".repeat(43)]);
        foreground.ready("d".repeat(43));
        expect(tracks).toHaveLength(1);
        await element("mic").onclick?.();
        expect(mode.attributes.get("aria-pressed")).toBe("false");
        expect(tracks[1]?.enabled).toBe(false);
        expect(worklets).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(80);
        expect(foreground.pcm()).toEqual([Buffer.alloc(2560).toString("base64")]);
        await mode.onclick?.();
        expect(tracks[1]?.enabled).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  }),
);
