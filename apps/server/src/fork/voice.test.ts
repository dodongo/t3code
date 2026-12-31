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
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import { vi } from "vite-plus/test";
import { realTest } from "../../testkit/realTest.ts";
import { ForkHooks } from "./ForkHooks.ts";
import { voiceRoute } from "./voice.ts";

realTest(it.effect)(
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
        onsubmit: undefined as ((event: { preventDefault(): void }) => void) | undefined,
        onkeydown: undefined as
          | ((event: {
              key: string;
              isComposing: boolean;
              shiftKey: boolean;
              preventDefault(): void;
            }) => void)
          | undefined,
        value: "",
        disabled: false,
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
    bufferedAmount = 0;
    readonly sent: Array<{ type: string; audio?: string; audioId?: number; seq?: number }> = [];
    readonly close = vi.fn();
    onclose?: () => void;
    onmessage?: (event: { data: Uint8Array }) => void;
    readonly protocols: string[];
    constructor(_url: string, protocols: string[]) {
      this.protocols = protocols;
      sockets.push(this);
    }
    readonly send = vi.fn((bytes: Uint8Array) => {
      this.sent.push(JSON.parse(new TextDecoder().decode(bytes)));
    });
    receive(message: Record<string, unknown>) {
      this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(message) + "\n") });
    }
    ready(resumeToken: string, audioAck?: boolean) {
      this.receive({
        type: "ready",
        title: "Voice test",
        destinations: "CC-Voice: quick-model. CC-Main: work-model.",
        realtime: true,
        astraVoice: true,
        threadVoice: true,
        heartbeat: true,
        resumeToken,
        audioAck,
        typedVoice: true,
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
      return { connect, disconnect };
    }
    createAnalyser() {
      return { connect, getFloatTimeDomainData: vi.fn() };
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
  const requestAnimationFrame = vi.fn((_callback: (time: number) => void) => 1);
  const motion = { matches: true };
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
    performance,
    matchMedia: () => motion,
    requestAnimationFrame,
    cancelAnimationFrame: vi.fn(),
  };
  const scripts = Array.from(
    voiceHtml.matchAll(/<script>([\s\S]*?)<\/script>/g),
    ([, script]) => script,
  );
  NodeVM.runInNewContext(scripts.join("\n"), sandbox, { filename: "voice.html" });
  document.dispatchEvent(new Event("DOMContentLoaded"));
  return {
    element,
    sockets,
    document,
    tracks,
    worklets,
    sources,
    constructWorklet,
    getUserMedia,
    motion,
    requestAnimationFrame,
  };
}

const speech = Buffer.alloc(2560, 42).toString("base64");
const captured = new Uint8Array(2560).fill(42).buffer;
const submit = { preventDefault: vi.fn() };
const enter = { ...submit, key: "Enter", shiftKey: false, isComposing: false };

function voicePageTest(
  name: string,
  test: (page: ReturnType<typeof openVoicePage>) => Promise<void>,
) {
  it.effect(name, () =>
    Effect.gen(function* () {
      const html = yield* readVoiceHtml;
      yield* Effect.promise(async () => {
        vi.useFakeTimers();
        try {
          await test(openVoicePage(html));
        } finally {
          vi.useRealTimers();
        }
      });
    }),
  );
}

voicePageTest(
  "sleeps between typed replies and resumes for playback and capture",
  async ({ element, sockets, requestAnimationFrame, motion }) => {
    motion.matches = false;
    const socket = sockets[0]!;
    socket.ready("b".repeat(43));
    await element("voice-one-way").onclick?.();
    expect(requestAnimationFrame).not.toHaveBeenCalled();
    socket.receive({ type: "pcm", audio: speech });
    expect(requestAnimationFrame).toHaveBeenCalledOnce();
    socket.receive({ type: "interrupt" });
    requestAnimationFrame.mock.calls[0]![0](100);
    expect(requestAnimationFrame).toHaveBeenCalledOnce();
    await element("voice-two-way").onclick?.();
    expect(requestAnimationFrame).toHaveBeenCalledTimes(2);
  },
);

voicePageTest(
  "starts Ready and Off, then sends typed voice without permission or PCM",
  async ({ element, sockets, getUserMedia, sources }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43));
    expect(element("voice-off").attributes.get("aria-pressed")).toBe("true");
    expect(element("voice-two-way").disabled).toBe(false);
    expect(element("responder").textContent).toBe("Voice");
    expect(element("routing").textContent).toContain("CC-Voice: quick-model. CC-Main: work-model.");
    expect(element("routing").textContent).not.toMatch(/Astra|Bedrock|Opus/);
    expect(element("voice-one-way").disabled).toBe(false);
    await element("voice-one-way").onclick?.();
    expect(element("voice-off").attributes.get("aria-pressed")).toBe("false");
    expect(element("voice-one-way").attributes.get("aria-pressed")).toBe("true");
    expect(element("voice-composer").hidden).toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(socket.sent).toEqual([
      { type: "ping" },
      { type: "start-realtime", threadVoice: true },
      { type: "mode", mode: "one-way" },
      { type: "ping" },
    ]);
    socket.receive({ type: "pong" });
    const text = element("voice-text");
    for (const invalid of ["  ", "🦊".repeat(1001)]) {
      text.value = invalid;
      element("voice-composer").onsubmit?.(submit);
      expect(text.value).toBe(invalid);
    }
    expect(socket.sent).toHaveLength(4);
    text.value = "  Tell me more  ";
    text.onkeydown?.({ ...enter, isComposing: true });
    text.onkeydown?.({ ...enter, shiftKey: true });
    expect(socket.sent).toHaveLength(4);
    text.onkeydown?.(enter);
    expect(socket.sent.at(-1)).toEqual({ type: "text", text: "Tell me more" });
    expect(text.value).toBe("");
    text.value = "🦊".repeat(1000);
    element("voice-composer").onsubmit?.(submit);
    expect(socket.sent.at(-1)).toEqual({ type: "text", text: "🦊".repeat(1000) });
    socket.receive({ type: "pcm", audio: speech });
    expect(sources[0]?.start).toHaveBeenCalledOnce();
  },
);

voicePageTest(
  "switches live without dropping playback, captures during replies, interrupts and restarts",
  async ({ element, sockets, getUserMedia, tracks, sources, worklets }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43));
    await element("voice-one-way").onclick?.();
    socket.receive({ type: "pcm", audio: speech });
    const reply = sources[0]!;
    await element("voice-two-way").onclick?.();
    expect(getUserMedia).toHaveBeenCalledExactlyOnceWith({
      audio: { echoCancellation: true, channelCount: 1 },
    });
    expect(reply.stop).not.toHaveBeenCalled();
    expect(tracks[0]?.enabled).toBe(true);
    const stale = worklets[0]?.port.onmessage;
    stale?.({ data: captured });
    expect(socket.sent.at(-1)).toEqual({ type: "pcm", audio: speech });
    element("voice-text").value = "not in two-way";
    element("voice-composer").onsubmit?.(submit);
    expect(socket.sent.some(({ type }) => type === "text")).toBe(false);
    await element("voice-one-way").onclick?.();
    expect(reply.stop).not.toHaveBeenCalled();
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(worklets[0]?.port.close).toHaveBeenCalledOnce();
    stale?.({ data: captured });
    await vi.advanceTimersByTimeAsync(500);
    expect(socket.pcm()).toEqual([speech]);
    expect(socket.sent.filter(({ type }) => type !== "pcm")).toEqual([
      { type: "ping" },
      { type: "start-realtime", threadVoice: true },
      { type: "mode", mode: "one-way" },
      { type: "mode", mode: "two-way" },
      { type: "mode", mode: "one-way" },
    ]);
    socket.receive({ type: "interrupt" });
    expect(reply.stop).toHaveBeenCalledOnce();
    socket.receive({ type: "pcm", audio: speech });
    await element("voice-off").onclick?.();
    expect(sources[1]?.stop).toHaveBeenCalledOnce();
    expect(socket.sent.at(-1)).toEqual({ type: "stop" });
    expect(element("voice-off").attributes.get("aria-pressed")).toBe("true");
    socket.receive({ type: "stopped" });
    await element("voice-two-way").onclick?.();
    expect(socket.sent.at(-1)).toEqual({ type: "start-realtime", threadVoice: true });
    expect(tracks[1]?.enabled).toBe(true);
    await element("mic").onclick?.();
    expect(tracks[1]?.stop).toHaveBeenCalledOnce();
    socket.receive({ type: "stopped" });
    await element("voice-one-way").onclick?.();
    expect(socket.sent.at(-1)).toEqual({ type: "mode", mode: "one-way" });
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  },
);

voicePageTest(
  "retries foreground one-way without resending text and requires explicit background restart",
  async ({ element, sockets, getUserMedia, document }) => {
    const initial = sockets[0]!;
    initial.ready("b".repeat(43));
    await element("voice-one-way").onclick?.();
    initial.send.mockImplementationOnce(() => {
      throw new Error("Network lost");
    });
    const text = element("voice-text");
    text.value = "Keep this draft";
    element("voice-composer").onsubmit?.(submit);
    expect(text.value).toBe("Keep this draft");
    await vi.advanceTimersByTimeAsync(250);
    const resumed = sockets[1]!;
    expect(resumed.protocols).toEqual(["voice-v1", "b".repeat(43)]);
    resumed.ready("c".repeat(43));
    expect(resumed.sent).toEqual([
      { type: "ping" },
      { type: "start-realtime", threadVoice: true },
      { type: "mode", mode: "one-way" },
    ]);
    expect(text.value).toBe("Keep this draft");
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    const foreground = sockets[2]!;
    foreground.ready("d".repeat(43));
    expect(foreground.sent).toEqual([{ type: "ping" }]);
    await element("voice-one-way").onclick?.();
    expect(foreground.sent.at(-1)).toEqual({ type: "mode", mode: "one-way" });
    foreground.onclose?.();
    await element("voice-off").onclick?.();
    await vi.advanceTimersByTimeAsync(250);
    const afterOff = sockets[3]!;
    afterOff.ready("e".repeat(43));
    expect(afterOff.sent).toEqual([{ type: "ping" }]);
    expect(getUserMedia).not.toHaveBeenCalled();
  },
);

voicePageTest(
  "invalidates late permission on Off or another mode and recovers from denial",
  async ({ element, sockets, getUserMedia, sources, tracks, constructWorklet }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43));
    const start = element("voice-two-way");
    const oneWay = element("voice-one-way");
    const off = element("voice-off");
    const lateTrack = { enabled: true, stop: vi.fn() };
    let grant!: () => void;
    getUserMedia.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = () =>
            resolve({ getTracks: () => [lateTrack], getAudioTracks: () => [lateTrack] });
        }),
    );
    const pending = start.onclick?.();
    await off.onclick?.();
    await oneWay.onclick?.();
    grant();
    await pending;
    expect(lateTrack.stop).toHaveBeenCalledOnce();
    expect(socket.sent.at(-1)).toEqual({ type: "mode", mode: "one-way" });

    socket.receive({ type: "pcm", audio: speech });
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error(), { name: "NotAllowedError" }));
    await start.onclick?.();
    expect(oneWay.attributes.get("aria-pressed")).toBe("true");
    expect(element("notice").textContent).toContain("microphone access");
    expect(sources[0]?.stop).not.toHaveBeenCalled();

    constructWorklet.mockImplementationOnce(() => {
      throw new Error("Capture unavailable");
    });
    await start.onclick?.();
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(socket.sent.at(-1)).toEqual({ type: "mode", mode: "one-way" });
    await start.onclick?.();
    expect(socket.sent.at(-1)).toEqual({ type: "mode", mode: "two-way" });
    expect(tracks[1]?.enabled).toBe(true);
  },
);

voicePageTest(
  "does not send unsupported messages to a service without typed voice",
  async ({ element, sockets, getUserMedia }) => {
    const socket = sockets[0]!;
    socket.receive({
      type: "ready",
      title: "Legacy voice",
      realtime: true,
      astraVoice: true,
      threadVoice: true,
    });
    expect(element("voice-one-way").disabled).toBe(true);
    await element("voice-one-way").onclick?.();
    expect(getUserMedia).not.toHaveBeenCalled();
    await element("voice-two-way").onclick?.();
    expect(socket.sent).toEqual([{ type: "start-realtime", threadVoice: true }]);
  },
);

voicePageTest(
  "keeps the link alive while Off at the idle heartbeat interval",
  async ({ element, sockets }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43));
    await vi.advanceTimersByTimeAsync(29999);
    expect(socket.sent).toEqual([{ type: "ping" }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.sent).toEqual([{ type: "ping" }, { type: "ping" }]);
    socket.receive({ type: "pong" });
    await element("voice-one-way").onclick?.();
    await vi.advanceTimersByTimeAsync(3000);
    expect(socket.sent.at(-1)).toEqual({ type: "ping" });
    socket.receive({ type: "pong" });
    await element("voice-off").onclick?.();
    socket.receive({ type: "interrupt" });
    socket.receive({ type: "stopped" });
    await vi.advanceTimersByTimeAsync(3000);
    expect(socket.sent.at(-1)).toEqual({ type: "stop" });
    await vi.advanceTimersByTimeAsync(27000);
    expect(socket.sent.at(-1)).toEqual({ type: "ping" });
  },
);

voicePageTest(
  "reconnects duplex without a new mic request and releases it if turned Off while reconnecting",
  async ({ element, sockets, tracks, getUserMedia, worklets }) => {
    const first = sockets[0]!;
    first.ready("b".repeat(43));
    await element("voice-two-way").onclick?.();
    const stale = worklets[0]?.port.onmessage;
    first.onclose?.();
    expect(tracks[0]?.enabled).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    const retry = sockets[1]!;
    retry.ready("c".repeat(43));
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(tracks[0]?.enabled).toBe(true);
    stale?.({ data: captured });
    expect(retry.pcm()).toEqual([]);
    worklets[1]?.port.onmessage?.({ data: captured });
    expect(retry.pcm()).toEqual([speech]);
    retry.onclose?.();
    await vi.advanceTimersByTimeAsync(250);
    await element("voice-off").onclick?.();
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    const off = sockets[2]!;
    off.ready("d".repeat(43));
    expect(off.sent).toEqual([{ type: "ping" }]);
  },
);

voicePageTest(
  "replays only outstanding audio after pong without restarting capture",
  async ({ element, sockets, worklets, constructWorklet, getUserMedia, tracks }) => {
    const first = sockets[0]!;
    first.ready("b".repeat(43), true);
    await element("voice-two-way").onclick?.();
    const audioId = first.sent.at(-1)?.audioId;
    expect(Number.isInteger(audioId)).toBe(true);
    expect(audioId).toBeGreaterThan(0);
    const start = { type: "start-realtime", threadVoice: true, audioId };
    expect(first.sent.at(-1)).toEqual(start);
    const capture = worklets[0]!.port;
    capture.onmessage?.({ data: captured });
    expect(first.sent.at(-1)).toEqual({ type: "pcm", seq: 1, audio: speech });
    first.receive({ type: "ack", audioId, seq: 1 });
    capture.onmessage?.({ data: captured });
    const second = { type: "pcm", seq: 2, audio: speech };
    expect(first.sent.at(-1)).toEqual(second);
    first.onclose?.();
    expect(tracks[0]?.enabled).toBe(true);
    expect(element("notice").textContent).toContain("Still listening");
    capture.onmessage?.({ data: new Uint8Array(2560).fill(43).buffer });
    await vi.advanceTimersByTimeAsync(250);
    const retry = sockets[1]!;
    retry.ready("c".repeat(43), true);
    expect(retry.sent).toEqual([
      { type: "ping" },
      start,
      second,
      { type: "pcm", seq: 3, audio: Buffer.alloc(2560, 43).toString("base64") },
    ]);
    expect(constructWorklet).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledOnce();
    retry.receive({ type: "ack", audioId, seq: 3 });
    capture.onmessage?.({ data: captured });
    const fourth = { type: "pcm", seq: 4, audio: speech };
    expect(retry.sent.at(-1)).toEqual(fourth);
    retry.onclose?.();
    await vi.advanceTimersByTimeAsync(250);
    sockets[2]!.ready("d".repeat(43), true);
    expect(sockets[2]!.sent).toEqual([{ type: "ping" }, start, fourth]);
  },
);

voicePageTest(
  "stops a rejected audio stream and allows a fresh microphone on the same link",
  async ({ element, sockets, tracks, worklets }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43), true);
    await element("voice-two-way").onclick?.();
    const audioId = socket.sent.at(-1)!.audioId!;
    worklets[0]!.port.onmessage?.({ data: captured });
    const rejection = { type: "notice", stopAudioId: audioId, text: "Repeat your last thought." };
    socket.receive(rejection);
    expect(tracks[0]!.stop).toHaveBeenCalledOnce();
    expect(socket.sent.at(-1)).toEqual({ type: "stop" });
    socket.receive({ type: "stopped" });
    await vi.advanceTimersByTimeAsync(2000);
    expect(element("notice").textContent).toBe(rejection.text);
    expect(sockets).toHaveLength(1);
    await element("voice-two-way").onclick?.();
    expect(socket.sent.at(-1)!.audioId).toBeGreaterThan(audioId);
    socket.receive(rejection);
    expect(tracks[1]!.enabled).toBe(true);
    worklets[1]!.port.onmessage?.({ data: captured });
    expect(socket.sent.at(-1)).toEqual({ type: "pcm", seq: 1, audio: speech });
  },
);

voicePageTest(
  "flushes queued capture when socket pressure clears",
  async ({ element, sockets, worklets }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43), true);
    await element("voice-two-way").onclick?.();
    socket.bufferedAmount = 32769;
    worklets[0]!.port.onmessage?.({ data: captured });
    expect(socket.pcm()).toEqual([]);
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(250);
    expect(socket.sent.at(-1)).toEqual({ type: "pcm", seq: 1, audio: speech });
  },
);

voicePageTest(
  "discards one-way backlog and ignores acknowledgements from previous capture",
  async ({ element, sockets, worklets }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43), true);
    await element("voice-two-way").onclick?.();
    const oldId = socket.sent.at(-1)!.audioId!;
    worklets[0]!.port.onmessage?.({ data: captured });
    await element("voice-one-way").onclick?.();
    await element("voice-two-way").onclick?.();
    const audioId = socket.sent.at(-1)!.audioId!;
    expect(audioId).toBeGreaterThan(oldId);
    expect(socket.sent.at(-1)).toEqual({ type: "mode", mode: "two-way", audioId });
    worklets[1]!.port.onmessage?.({ data: new Uint8Array(2560).fill(44).buffer });
    socket.receive({ type: "ack", audioId: oldId, seq: 1 });
    socket.onclose?.();
    await vi.advanceTimersByTimeAsync(250);
    const retry = sockets[1]!;
    retry.ready("c".repeat(43), true);
    expect(retry.sent).toEqual([
      { type: "ping" },
      { type: "start-realtime", threadVoice: true, audioId },
      { type: "pcm", seq: 1, audio: Buffer.alloc(2560, 44).toString("base64") },
    ]);
  },
);

voicePageTest(
  "recovers a silent socket and rejects impossible acknowledgements",
  async ({ element, sockets, tracks, worklets }) => {
    const first = sockets[0]!;
    first.ready("b".repeat(43), true);
    await element("voice-two-way").onclick?.();
    const audioId = first.sent.at(-1)?.audioId;
    worklets[0]!.port.onmessage?.({ data: captured });
    await vi.advanceTimersByTimeAsync(1750);
    expect(first.close).toHaveBeenCalledOnce();
    const resumed = sockets[1]!;
    resumed.ready("c".repeat(43), true);
    expect(resumed.sent.at(-1)).toEqual({ type: "pcm", seq: 1, audio: speech });
    resumed.receive({ type: "ack", audioId, seq: 2 });
    expect(tracks[0]?.stop).toHaveBeenCalledOnce();
    expect(resumed.close).toHaveBeenCalledOnce();
  },
);

for (const reason of ["Off", "hidden", "overflow", "unacked expiry", "disconnect expiry"]) {
  voicePageTest(
    `drops negotiated capture on ${reason} without automatic restart`,
    async ({ element, sockets, tracks, worklets, document }) => {
      const socket = sockets[0]!;
      socket.ready("b".repeat(43), true);
      await element("voice-two-way").onclick?.();
      const port = worklets[0]!.port;
      const capture = port.onmessage!;
      if (reason !== "disconnect expiry") capture({ data: captured });
      if (reason === "overflow") {
        for (let i = 1; i < 62; i++) capture({ data: captured });
        expect(tracks[0]!.stop).not.toHaveBeenCalled();
        capture({ data: captured });
      } else if (reason.endsWith("expiry")) {
        if (reason === "disconnect expiry") socket.onclose?.();
        await vi.advanceTimersByTimeAsync(4999);
        expect(tracks[0]!.stop).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      } else {
        socket.onclose?.();
        if (reason === "Off") await element("voice-off").onclick?.();
        else {
          document.hidden = true;
          document.dispatchEvent(new Event("visibilitychange"));
          document.hidden = false;
          document.dispatchEvent(new Event("visibilitychange"));
        }
      }
      expect(tracks[0]!.stop).toHaveBeenCalledOnce();
      expect(port.close).toHaveBeenCalledOnce();
      capture({ data: captured });
      if (reason === "overflow" || reason === "unacked expiry") socket.onclose?.();
      await vi.advanceTimersByTimeAsync(250);
      const retry = sockets[1]!;
      retry.ready("c".repeat(43), true);
      expect(retry.sent).toEqual([{ type: "ping" }]);
      expect(worklets).toHaveLength(1);
    },
  );
}

voicePageTest(
  "recovers from permission denial directly from Ready",
  async ({ element, sockets, getUserMedia, tracks }) => {
    const socket = sockets[0]!;
    socket.ready("b".repeat(43));
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error(), { name: "NotAllowedError" }));
    await element("voice-two-way").onclick?.();
    expect(element("voice-off").attributes.get("aria-pressed")).toBe("true");
    expect(element("notice").textContent).toContain("microphone access");
    expect(socket.sent).toEqual([{ type: "ping" }]);
    await element("voice-two-way").onclick?.();
    expect(tracks[0]?.enabled).toBe(true);
    expect(socket.sent.at(-1)).toEqual({ type: "start-realtime", threadVoice: true });
  },
);
