import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
  EnvironmentId,
  ThreadId,
  type ReadAloudSettings,
  type SpeechSynthesisRequest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpClientResponse } from "effect/http";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { startVoiceReplies, voiceSpeakingAtom } from "./voiceReplies";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  synthesize: vi.fn<(request: SpeechSynthesisRequest) => Promise<Response>>(),
  readAloud: vi.fn<() => ReadAloudSettings>(),
  request: vi.fn<(url: string) => void>(),
}));
const threadId = ThreadId.make("thread");
const otherThread = ThreadId.make("other");
const detail = Atom.make<object | null>(null);
const config = Atom.make({ settings: { voice: { mode: "twoWay", threadId, setAt: "now" } } });

vi.mock("../components/ui/toast", () => ({ toastManager: { add: mocks.toast } }));
vi.mock("../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentSummaries: { environmentIdsAtom: Atom.make(["environment"]) } };
});
vi.mock("../state/server", () => ({ serverEnvironment: { configValueAtom: () => config } }));
const target = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment"),
  label: "Speech",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
vi.mock("../state/session", () => ({
  readPreparedConnection: () => ({
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
    target,
  }),
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => ({ readAloud: mocks.readAloud() }),
}));
vi.mock("../state/threads", () => ({
  environmentThreadDetails: { threadAtom: () => detail },
}));
vi.mock("../connection/runtime", async () => {
  const { Atom } = await import("effect/reactivity");
  const Layer = await import("effect/Layer");
  const { HttpClient } = await import("effect/http");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.promise(async () => {
            const path = new URL(request.url).pathname;
            mocks.request(path);
            switch (path) {
              case "/api/voice/synthesis/local/prepare":
                return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
              case "/api/voice/synthesis/local/models":
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, defaultModel: "kokoro-82m" }),
                );
              case "/api/voice/synthesis/local/stream": {
                if (request.body._tag !== "Uint8Array") throw new Error("Expected JSON body");
                const payload = JSON.parse(new TextDecoder().decode(request.body.body));
                return HttpClientResponse.fromWeb(request, await mocks.synthesize(payload));
              }
              default:
                return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
            }
          }),
        ),
      ),
    ),
  };
});

let appAtomRegistry: AtomRegistry.AtomRegistry;
vi.mock("../rpc/atomRegistry", () => ({
  get appAtomRegistry() {
    return appAtomRegistry;
  },
}));

function follow({
  suspendCue = false,
  pendingFirstPlay = false,
  readAloud = DEFAULT_READ_ALOUD_SETTINGS,
} = {}) {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval", "performance", "setTimeout", "clearTimeout"],
    now: 0,
  });
  const audio: MockAudio[] = [];
  const cues: MockAudioContext[] = [];
  class MockAudioContext {
    readonly sampleRate = 48_000;
    readonly destination = {};
    readonly source = { buffer: null, onended: () => {}, connect: vi.fn(), start: vi.fn() };
    readonly resume = vi.fn(async () => {
      if (suspendCue) await new Promise<void>(() => {});
    });
    readonly close = vi.fn(async () => {});
    constructor() {
      cues.push(this);
    }
    createBuffer(_channels: number, length: number) {
      return { getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() {
      return this.source;
    }
  }
  vi.stubGlobal("AudioContext", MockAudioContext);
  class MockAudio extends EventTarget {
    src = "";
    playbackRate = 1;
    volume = 1;
    readonly removeAttribute = vi.fn();
    readonly load = vi.fn();
    paused = true;
    ended = false;
    readonly pause = vi.fn(() => {
      this.paused = true;
    });
    readonly play = vi.fn(async () => {
      if (pendingFirstPlay && audio[0] === this) await new Promise<void>(() => {});
      this.paused = false;
      this.dispatchEvent(new Event("playing"));
    });
    constructor() {
      super();
      audio.push(this);
    }
  }
  vi.stubGlobal("Audio", MockAudio);
  mocks.synthesize.mockImplementation(async () => Response.json({ token: "stream-token" }));
  mocks.readAloud.mockReturnValue(readAloud);
  const registry = AtomRegistry.make();
  appAtomRegistry = registry;
  const speaking: boolean[] = [];
  const unsubscribe = registry.subscribe(voiceSpeakingAtom, (value) => speaking.push(value));
  const stop = startVoiceReplies(registry);
  return {
    audio,
    cues,
    speaking,
    reply: (ordinal: number, text: string) => {
      const id = `run-${ordinal}`;
      registry.set(detail, {
        projection: {
          runs: [{ id, ordinal, status: "completed", completedAt: DateTime.makeUnsafe(0) }],
          turnItems: [
            {
              type: "assistant_message",
              runId: id,
              ordinal,
              parentItemId: null,
              streaming: false,
              text,
            },
          ],
        },
      });
    },
    switchThread: () => {
      registry.set(detail, null);
      registry.set(config, {
        settings: { voice: { mode: "twoWay", threadId: otherThread, setAt: "later" } },
      });
    },
    [Symbol.dispose]: () => {
      stop();
      unsubscribe();
      registry.dispose();
    },
  };
}

async function flushPlayback() {
  await vi.advanceTimersByTimeAsync(0);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe(startVoiceReplies, () => {
  it("requests local synthesis with the Read Aloud model and voice", async () => {
    using voice = follow({
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider: "local",
        model: "kokoro-82m",
        voice: "af_bella",
        language: "en",
        speed: 1.25,
      },
    });
    voice.reply(1, "First reply.");
    await flushPlayback();
    expect(mocks.synthesize).toHaveBeenCalledExactlyOnceWith({
      text: "First reply.",
      model: "kokoro-82m",
      voice: "af_bella",
      language: "en",
      speed: 1.25,
    });
    expect(voice.audio[0]?.playbackRate).toBe(1.25);
    expect(mocks.request.mock.calls.flat()).toEqual([
      "/api/voice/synthesis/local/prepare",
      "/api/voice/synthesis/local/models",
      "/api/voice/synthesis/local/stream",
    ]);
  });

  it("plays the upstream default when Read Aloud uses a hosted provider", async () => {
    using voice = follow();
    mocks.readAloud.mockReturnValue({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "elevenlabs",
      model: "eleven_multilingual_v2",
      voice: "hosted-voice",
    });
    voice.reply(1, "First reply.");
    await flushPlayback();
    expect(mocks.synthesize).toHaveBeenCalledExactlyOnceWith({
      text: "First reply.",
      model: "kokoro-82m",
      voice: "",
      language: "auto",
      speed: 1,
    });
    expect(voice.audio[0]?.src).toBe(
      "https://environment.example.test/api/voice/synthesis/audio?token=stream-token",
    );
  });

  it("shows the upstream Settings instruction when synthesis needs a model", async () => {
    using voice = follow();
    mocks.synthesize.mockResolvedValueOnce(
      Response.json(
        { _tag: "SpeechSynthesisError", provider: "local", reason: "missing-model" },
        { status: 422 },
      ),
    );
    voice.reply(1, "First reply.");
    await flushPlayback();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        description: "Download a local speech model in Settings → Voice.",
      }),
    );
    expect(voice.audio).toHaveLength(0);
    expect(voice.speaking).toEqual([true, false]);
    voice.reply(2, "Try again.");
    await flushPlayback();
    expect(voice.audio).toHaveLength(1);
  });

  it.each(["paused", "ended"] as const)(
    "skips the fade and cue when tracked audio is %s",
    async (state) => {
      using voice = follow();
      voice.reply(1, "First reply.");
      await flushPlayback();
      const outgoing = voice.audio[0]!;
      outgoing[state] = true;
      voice.reply(2, "Latest reply.");
      expect(outgoing.pause).toHaveBeenCalledOnce();
      await flushPlayback();
      expect(voice.audio).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(150);
      expect(outgoing.volume).toBe(1);
      expect(voice.cues).toHaveLength(0);
    },
  );
  it("starts the latest reply when the cue context stays suspended", async () => {
    using voice = follow({ suspendCue: true });
    voice.reply(1, "First reply.");
    await flushPlayback();
    voice.reply(2, "Latest reply.");
    await vi.advanceTimersByTimeAsync(150);
    expect(voice.audio).toHaveLength(1);
    expect(voice.speaking).toEqual([true]);
    await vi.advanceTimersByTimeAsync(400);
    expect(voice.cues[0]?.close).toHaveBeenCalledOnce();
    expect(voice.audio).toHaveLength(2);
    voice.audio[1]?.dispatchEvent(new Event("ended"));
    await flushPlayback();
    expect(voice.speaking).toEqual([true, false]);
  });

  it("stops pending playback immediately without a fade or cue", async () => {
    using voice = follow({ pendingFirstPlay: true });
    voice.reply(1, "First reply.");
    await flushPlayback();
    expect(voice.audio[0]?.play).toHaveBeenCalledOnce();
    voice.reply(2, "Latest reply.");
    expect(voice.audio[0]?.pause).toHaveBeenCalledOnce();
    voice.audio[0]?.dispatchEvent(new Event("playing"));
    await vi.advanceTimersByTimeAsync(550);
    expect(voice.audio[0]?.volume).toBe(1);
    expect(voice.cues).toHaveLength(0);
    expect(voice.audio).toHaveLength(2);
    voice.audio[1]?.dispatchEvent(new Event("ended"));
    await flushPlayback();
    expect(voice.speaking).toEqual([true, false]);
  });

  it("fades the old audio, cues, and stays speaking until the latest reply ends", async () => {
    using voice = follow();
    voice.reply(1, "First reply.");
    await flushPlayback();
    expect(voice.audio[0]?.play).toHaveBeenCalledOnce();
    expect(voice.cues).toHaveLength(0);
    voice.reply(2, "New reply.");
    await vi.advanceTimersByTimeAsync(70);
    expect(voice.audio[0]?.volume).toBeLessThan(1);
    expect(voice.audio[0]?.pause).not.toHaveBeenCalled();
    expect(voice.cues).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(80);
    expect(voice.audio[0]?.pause).toHaveBeenCalledOnce();
    expect(voice.cues[0]?.source.start).toHaveBeenCalledOnce();
    expect(voice.audio).toHaveLength(1);
    expect(voice.speaking).toEqual([true]);
    voice.cues[0]?.source.onended();
    await flushPlayback();
    expect(mocks.synthesize.mock.calls.map(([request]) => request.text)).toEqual([
      "First reply.",
      "New reply.",
    ]);
    expect(voice.audio[1]?.play).toHaveBeenCalledOnce();
    expect(voice.speaking).toEqual([true]);
    voice.audio[1]?.dispatchEvent(new Event("ended"));
    await flushPlayback();
    expect(voice.speaking).toEqual([true, false]);
  });

  it("reads only the first and last of three quick replies", async () => {
    using voice = follow();
    voice.reply(1, "First reply.");
    await flushPlayback();
    voice.reply(2, "Skipped reply.");
    voice.reply(3, "Latest reply.");
    await vi.advanceTimersByTimeAsync(150);
    expect(voice.cues).toHaveLength(1);
    voice.cues[0]?.source.onended();
    await flushPlayback();
    expect(mocks.synthesize.mock.calls.map(([request]) => request.text)).toEqual([
      "First reply.",
      "Latest reply.",
    ]);
    expect(voice.audio).toHaveLength(2);
  });

  it("ignores a synthesis error after the reply is superseded", async () => {
    using voice = follow();
    const pending = Promise.withResolvers<Response>();
    mocks.synthesize.mockReturnValueOnce(pending.promise);
    voice.reply(1, "First reply.");
    await flushPlayback();
    voice.reply(2, "New reply.");
    pending.reject(new Error("Synthesis stopped"));
    await flushPlayback();
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(voice.audio).toHaveLength(1);
  });

  it("stops an in-progress cue on thread switch without playing the pending reply", async () => {
    using voice = follow();
    voice.reply(1, "First reply.");
    await flushPlayback();
    voice.reply(2, "New reply.");
    await vi.advanceTimersByTimeAsync(150);
    expect(voice.cues[0]?.source.start).toHaveBeenCalledOnce();
    voice.switchThread();
    await flushPlayback();
    expect(voice.cues[0]?.close).toHaveBeenCalledOnce();
    expect(voice.audio).toHaveLength(1);
    expect(voice.speaking).toEqual([true, false]);
  });

  it("synthesizes the whole reply as one stream", async () => {
    using voice = follow();
    voice.reply(1, "First sentence. Second sentence.");
    await flushPlayback();
    expect(mocks.synthesize.mock.calls.map(([request]) => request.text)).toEqual([
      "First sentence. Second sentence.",
    ]);
    expect(voice.audio).toHaveLength(1);
    voice.audio[0]?.dispatchEvent(new Event("ended"));
    await flushPlayback();
    expect(voice.audio).toHaveLength(1);
    expect(voice.speaking).toEqual([true, false]);
  });

  it("splits a reply longer than one synthesis request and plays the parts in order", async () => {
    using voice = follow();
    const sentence = `${"word ".repeat(99)}end.`;
    const text = Array.from({ length: 80 }, () => sentence).join(" ");
    voice.reply(1, text);
    await flushPlayback();
    const first = mocks.synthesize.mock.calls.map(([request]) => request.text);
    expect(first).toHaveLength(1);
    expect(first[0]!.length).toBeLessThanOrEqual(32_000);
    voice.audio[0]?.dispatchEvent(new Event("ended"));
    await flushPlayback();
    const parts = mocks.synthesize.mock.calls.map(([request]) => request.text);
    expect(parts).toHaveLength(2);
    expect(parts.join(" ")).toBe(text);
    expect(voice.audio).toHaveLength(2);
  });

  it("keeps waiting for a live stream that starts slowly", async () => {
    using voice = follow({ pendingFirstPlay: true });
    voice.reply(1, "First reply.");
    await flushPlayback();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(voice.audio[0]?.pause).not.toHaveBeenCalled();
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(voice.speaking).toEqual([true]);
  });

  it("stops playback on thread switch", async () => {
    using voice = follow();
    voice.reply(1, "First sentence. Second sentence.");
    await flushPlayback();
    voice.reply(2, "New reply.");
    voice.switchThread();
    expect(voice.audio[0]?.pause).toHaveBeenCalledOnce();
    expect(voice.audio[0]?.removeAttribute).toHaveBeenCalledWith("src");
    expect(voice.audio[0]?.load).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(150);
    expect(voice.cues).toHaveLength(0);
    expect(voice.audio).toHaveLength(1);
    expect(voice.speaking).toEqual([true, false]);
  });
});
