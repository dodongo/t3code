import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  VOICE_OFF,
  type EnvironmentId,
  type RunId,
  type ScopedThreadRef,
  type VoiceMode,
  type VoiceState,
} from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";

import { toastManager } from "../components/ui/toast";
import { getClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { environmentSummaries } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentThreadDetails } from "../state/threads";
import { startEnvironmentReadAloud, warmReadAloud } from "./readAloud";
import { toSpeakableSentences } from "./speakable";
import { playVoiceReplyCue } from "./voiceReplyCue";
import { latestReply } from "./voiceReplies.logic";

export type ActiveVoiceMode = Exclude<VoiceMode, "off">;

/** The thread that has voice: the newest voice turned on in any environment. */
export const voiceThreadAtom = Atom.make(
  (get): (ScopedThreadRef & { mode: ActiveVoiceMode; setAt: string }) | null => {
    let owner: (ScopedThreadRef & { mode: ActiveVoiceMode; setAt: string }) | null = null;
    for (const environmentId of get(environmentSummaries.environmentIdsAtom)) {
      const voice = get(serverEnvironment.configValueAtom(environmentId))?.settings.voice;
      if (voice === undefined || voice.mode === "off" || voice.threadId === null) continue;
      if (owner === null || voice.setAt > owner.setAt)
        owner = { environmentId, threadId: voice.threadId, mode: voice.mode, setAt: voice.setAt };
    }
    return owner;
  },
).pipe(Atom.withLabel("web-voice-thread"));

/** Whether a reply is being read aloud, so two-way voice stops listening meanwhile. */
export const voiceSpeakingAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-voice-speaking"),
);

/**
 * Gives voice in `mode` to `thread`, or turns it off everywhere for `null`; resolves whether it
 * saved and reports a failure.
 */
export async function setVoiceThread(
  registry: AtomRegistry.AtomRegistry,
  thread: ScopedThreadRef | null,
  mode: ActiveVoiceMode = "oneWay",
): Promise<boolean> {
  const setAt = new Date().toISOString();
  const results = await Promise.all(
    registry.get(environmentSummaries.environmentIdsAtom).map((environmentId) => {
      const current = registry.get(serverEnvironment.configValueAtom(environmentId))?.settings
        .voice;
      const voice: VoiceState | null =
        thread?.environmentId === environmentId
          ? { mode, threadId: thread.threadId, setAt }
          : current !== undefined && current.mode !== "off"
            ? VOICE_OFF
            : null;
      if (voice === null) return undefined;
      return runAtomCommand(
        registry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch: { voice } } },
        { label: "voice mode update" },
      );
    }),
  );
  const saved = results.every((result) => result === undefined || result._tag === "Success");
  if (!saved) toastManager.add({ type: "error", title: m(msg("Voice mode could not be saved")) });
  return saved;
}

/** Sets `thread`'s voice to `mode`; resolves whether it saved. */
export function changeVoiceMode(
  registry: AtomRegistry.AtomRegistry,
  thread: ScopedThreadRef,
  mode: VoiceMode,
): Promise<boolean> {
  return mode === "off" ? setVoiceThread(registry, null) : setVoiceThread(registry, thread, mode);
}

/** `thread`'s voice mode. */
export function threadVoiceMode(
  voiceThread: { threadId: string; mode: ActiveVoiceMode } | null,
  thread: ScopedThreadRef,
): VoiceMode {
  return voiceThread?.threadId === thread.threadId ? voiceThread.mode : "off";
}

function reportVoiceFailure(error: unknown) {
  toastManager.add({
    type: "error",
    title: m(msg("Voice replies failed")),
    description: error instanceof Error ? error.message : String(error),
  });
}

function voiceReplySettings(environmentId: EnvironmentId) {
  const settings = getClientSettings().readAloud;
  if (settings.provider === "local") {
    return { ...settings, environmentId: settings.environmentId ?? environmentId };
  }
  return { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "local" as const, environmentId };
}

interface ReplyAudio {
  audio: HTMLAudioElement;
  stop: () => void;
}

function play(
  media: string | Blob,
  rate: number,
  signal: AbortSignal,
  followSignal: AbortSignal,
  track: (audio: ReplyAudio | null) => void,
): Promise<void> {
  const url = typeof media === "string" ? media : URL.createObjectURL(media);
  const audio = new Audio();
  audio.crossOrigin = "anonymous";
  audio.src = url;
  audio.defaultPlaybackRate = audio.playbackRate = rate;
  return new Promise<void>((resolve, reject) => {
    let finished = false;
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      track(null);
      clearTimeout(startTimeout);
      signal.removeEventListener("abort", stop);
      followSignal.removeEventListener("abort", stop);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      if (typeof media !== "string") URL.revokeObjectURL(url);
      if (error === undefined) resolve();
      else reject(error);
    };
    const stop = () => finish();
    const startTimeout = setTimeout(
      () => finish(new Error("The reply audio did not start.")),
      5_000,
    );
    signal.addEventListener("abort", stop);
    followSignal.addEventListener("abort", stop);
    audio.addEventListener("ended", () => finish());
    audio.addEventListener("error", () => finish(new Error("The reply audio could not play.")));
    audio.addEventListener(
      "playing",
      () => {
        if (finished) return;
        clearTimeout(startTimeout);
        signal.removeEventListener("abort", stop);
        track({ audio, stop });
      },
      { once: true },
    );
    audio.play().catch(finish);
  });
}

/** Reads one sentence while the next is synthesized. */
async function readAloud(
  environmentId: EnvironmentId,
  text: string,
  signal: AbortSignal,
  followSignal: AbortSignal,
  track: (audio: ReplyAudio | null) => void,
) {
  const sentences = toSpeakableSentences(text);
  const settings = voiceReplySettings(environmentId);
  const speak = async (sentence: string, prefetch: boolean) => {
    const speech = await startEnvironmentReadAloud(sentence, settings, signal, undefined);
    let media: string | Blob = speech.url;
    if (prefetch) {
      const response = await fetch(speech.url, { signal });
      if (!response.ok) throw new Error("The reply audio could not load.");
      media = await response.blob();
    }
    return { media, rate: speech.rate(settings.speed) };
  };
  let next = sentences.length > 0 ? speak(sentences[0]!, false) : null;
  for (let index = 0; next !== null; index += 1) {
    const speech = await next;
    if (signal.aborted) return;
    const following = sentences[index + 1];
    next = following === undefined ? null : speak(following, true);
    // A stop leaves the prefetched sentence unread.
    next?.catch(() => undefined);
    await play(speech.media, speech.rate, signal, followSignal, track);
    if (signal.aborted) return;
  }
}

/**
 * Reads the voice thread's replies aloud as its runs complete. Replies that finished before
 * this window started following the thread stay silent.
 */
export function startVoiceReplies(registry: AtomRegistry.AtomRegistry): () => void {
  let session: { key: string; stop: () => void } | null = null;

  const follow = (thread: ScopedThreadRef) => {
    const controller = new AbortController();
    const followedAtMs = Date.now();
    let lastRunId: RunId | null = null;
    let activeReply: AbortController | null = null;
    let currentAudio: ReplyAudio | null = null;
    let transition: Promise<void> | null = null;
    const track = (audio: ReplyAudio | null) => {
      currentAudio = audio;
    };
    warmReadAloud(voiceReplySettings(thread.environmentId));
    const unsubscribe = registry.subscribe(
      environmentThreadDetails.threadAtom(thread),
      (detail) => {
        if (detail === null) return;
        const reply = latestReply(detail.projection);
        if (reply === null || reply.runId === lastRunId || reply.completedAtMs < followedAtMs)
          return;
        lastRunId = reply.runId;
        activeReply?.abort();
        const playback = new AbortController();
        activeReply = playback;
        const signal = AbortSignal.any([controller.signal, playback.signal]);
        if (transition === null && currentAudio !== null) {
          const outgoing = currentAudio;
          if (outgoing.audio.paused || outgoing.audio.ended) outgoing.stop();
          else
            transition = (async () => {
              const duration = 150;
              const started = performance.now();
              const volume = outgoing.audio.volume;
              await new Promise<void>((resolve) => {
                const finish = () => {
                  clearInterval(timer);
                  clearTimeout(deadline);
                  controller.signal.removeEventListener("abort", finish);
                  resolve();
                };
                const timer = setInterval(() => {
                  const remaining = Math.max(0, 1 - (performance.now() - started) / duration);
                  outgoing.audio.volume = volume * remaining;
                }, 10);
                const deadline = setTimeout(finish, duration);
                controller.signal.addEventListener("abort", finish, { once: true });
              });
              outgoing.stop();
              await playVoiceReplyCue(controller.signal);
            })()
              .catch((error: unknown) => {
                if (!controller.signal.aborted) reportVoiceFailure(error);
              })
              .finally(() => {
                transition = null;
              });
        }
        registry.set(voiceSpeakingAtom, true);
        void Promise.resolve().then(async () => {
          await transition;
          if (signal.aborted) return;
          try {
            await readAloud(thread.environmentId, reply.text, signal, controller.signal, track);
          } catch (error) {
            if (!signal.aborted) reportVoiceFailure(error);
          } finally {
            if (!signal.aborted) {
              activeReply = null;
              registry.set(voiceSpeakingAtom, false);
            }
            playback.abort();
          }
        });
      },
      { immediate: true },
    );
    return () => {
      unsubscribe();
      controller.abort();
      if (activeReply !== null) registry.set(voiceSpeakingAtom, false);
    };
  };

  const sync = (thread: ScopedThreadRef | null) => {
    const key = thread === null ? null : `${thread.environmentId}\u0000${thread.threadId}`;
    if (session?.key === key) return;
    session?.stop();
    session = thread === null || key === null ? null : { key, stop: follow(thread) };
  };
  const unsubscribe = registry.subscribe(voiceThreadAtom, sync, { immediate: true });
  return () => {
    unsubscribe();
    sync(null);
  };
}
