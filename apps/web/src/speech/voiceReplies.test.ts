import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { startVoiceReplies, voiceSpeakingAtom } from "./voiceReplies";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  synthesize: vi.fn<(text: string) => Promise<Uint8Array>>(),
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
vi.mock("../state/session", () => ({ readPreparedConnection: () => ({}) }));
vi.mock("../state/threads", () => ({
  environmentThreadDetails: { threadAtom: () => detail },
}));
vi.mock("@t3tools/client-runtime/voice-input", () => ({
  prepareEnvironmentSpeech: () => Promise.resolve(),
  speakEnvironmentText: (_prepared: object, text: string) => mocks.synthesize(text),
}));
vi.mock("./runEnvironmentSpeech", () => ({ runEnvironmentSpeech: (result: object) => result }));

function follow({ suspendCue = false, pendingFirstPlay = false } = {}) {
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
    volume = 1;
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
  mocks.synthesize.mockResolvedValue(new Uint8Array([0]));
  const registry = AtomRegistry.make();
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
    expect(mocks.synthesize.mock.calls).toEqual([["First reply."], ["New reply."]]);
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
    expect(mocks.synthesize.mock.calls).toEqual([["First reply."], ["Latest reply."]]);
    expect(voice.audio).toHaveLength(2);
  });

  it("ignores a synthesis error after the reply is superseded", async () => {
    using voice = follow();
    const pending = Promise.withResolvers<Uint8Array>();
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

  it("stops playback and drops prefetched audio on thread switch", async () => {
    using voice = follow();
    voice.reply(1, "First sentence. Second sentence.");
    await flushPlayback();
    expect(mocks.synthesize.mock.calls).toEqual([["First sentence."], ["Second sentence."]]);
    voice.reply(2, "New reply.");
    voice.switchThread();
    expect(voice.audio[0]?.pause).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(150);
    expect(voice.cues).toHaveLength(0);
    expect(voice.audio).toHaveLength(1);
    expect(voice.speaking).toEqual([true, false]);
  });
});
