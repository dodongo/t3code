import { isCompactionCommandMessage, isMainThread } from "@t3tools/contracts/orchestrationV2";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type { ProviderAdapterTurnInput, PromptSuggestionRequest } from "./ProviderAdapter.ts";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { toJsonSchemaObject } from "./textGenerationUtils.ts";

// A delivered steer has its own sender and attachments, with no inline history from the opening prompt.
export function promptSuggestionSource(
  turn: ProviderAdapterTurnInput,
  steer: ProviderAdapterTurnInput["message"] | undefined,
) {
  if (steer === undefined) return turn;
  const { appThread, threadId, runId } = turn;
  return { appThread, threadId, runId, message: steer };
}

export function canSuggestPrompt(turn: {
  readonly appThread: ProviderAdapterTurnInput["appThread"];
  readonly message: Omit<ProviderAdapterTurnInput["message"], "messageId">;
  readonly resume?: boolean;
  readonly restartContinuationOfRunId?: ProviderAdapterTurnInput["restartContinuationOfRunId"];
}): boolean {
  const { message } = turn;
  return (
    !turn.resume &&
    turn.restartContinuationOfRunId === undefined &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    isMainThread(turn.appThread) &&
    !isCompactionCommandMessage({
      role: "user",
      text: message.text,
      attachments: message.attachments,
    })
  );
}

const Prediction = Schema.Struct({ suggestion: Schema.NullOr(Schema.String) });
const decodePrediction = Schema.decodeOption(Schema.fromJsonString(Prediction));

export const PROMPT_SUGGESTION_INSTRUCTION = `This is an app-generated request for a suggested next user message. The user did not write this message.

Your suggestion will appear in the user's empty message composer. They can accept it, edit it, or ignore it; it will not be sent automatically.

Predict the single message this user is most likely to type next from the visible conversation. Use the whole conversation to understand their current intent and the latest exchange. Choose the action and specific object that best continue that intent, rather than a generally useful follow-up. Express its core naturally in the user's voice, keeping the requirements needed to retain its meaning. Choose the strongest grounded move even if several continuations are possible; uncertainty about exact wording or incidental details is not a reason to return null. Only return null when the conversation involves personal, emotional, or interpersonal matters. Or when the user has asked the model to quiz them and a prediction would reveal an answer.

Set suggestion to exactly one natural user message, one line, at most 240 characters, or null. No alternatives or explanation.

Return only JSON matching this schema: ${JSON.stringify(toJsonSchemaObject(Prediction))}.`;

/** Null means an explicit abstention, undefined means an invalid model response. */
export function decodePromptSuggestion(raw: string | null): string | null | undefined {
  const json = (raw ?? "").trim().replace(/^```(?:json)?\n([^]*)\n```$/, "$1");
  const decoded = decodePrediction(json, { onExcessProperty: "error" });
  if (Option.isNone(decoded)) return undefined;
  const text = decoded.value.suggestion?.trim();
  if (text === undefined) return null;
  if (!text || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) || Array.from(text).length > 240)
    return undefined;
  return text;
}

const encodeRun = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const PROMPT_HISTORY_MESSAGES = 256;
const PROMPT_HISTORY_CHARS = 128_000;

interface PromptHistoryMessage {
  readonly runId: string | null;
  readonly role: string;
  readonly text: string;
}

/**
 * Builds prediction requests whose history starts at the same run every turn, so providers can
 * reuse their prompt cache. Once the history outgrows its limit, it restarts at half that size.
 */
export const makePromptSuggestionRequests = () => {
  const firstRuns = new Map<string, string | null>();
  return Effect.fnUntraced(function* (
    threadId: string,
    messages: ReadonlyArray<PromptHistoryMessage>,
    { mayStartMidRun }: { readonly mayStartMidRun: boolean },
  ) {
    const runs: Array<Array<PromptHistoryMessage>> = [];
    for (const message of messages) {
      const run = runs.at(-1);
      if (run?.[0]?.runId === message.runId) run.push(message);
      else runs.push([message]);
    }
    if (mayStartMidRun && runs.length > 1) runs.shift();
    const fits = (start: number, messageLimit: number, charLimit: number) => {
      const kept = runs.slice(start).flat();
      return (
        kept.length <= messageLimit &&
        kept.reduce((total, { text }) => total + text.length, 0) <= charLimit
      );
    };
    const firstRun = firstRuns.get(threadId);
    let start = runs.findIndex((run) => run[0]?.runId === firstRun);
    if (start < 0 || !fits(start, PROMPT_HISTORY_MESSAGES, PROMPT_HISTORY_CHARS)) {
      start = runs.findIndex((_, index) =>
        fits(index, PROMPT_HISTORY_MESSAGES / 2, PROMPT_HISTORY_CHARS / 2),
      );
      if (start < 0) start = Math.max(0, runs.length - 1);
      firstRuns.set(threadId, runs[start]?.[0]?.runId ?? null);
    }
    const history = yield* Effect.forEach(runs.slice(start), (run) => {
      let remaining = PROMPT_HISTORY_CHARS;
      return encodeRun(
        run
          .toReversed()
          .flatMap(({ role, text }) => {
            if (remaining <= 0) return [];
            const content = text.slice(-remaining);
            remaining -= content.length;
            return [{ role, text: content }];
          })
          .reverse(),
      );
    });
    return {
      history: ["Visible conversation, one JSON array of messages per run:", ...history],
      instruction: PROMPT_SUGGESTION_INSTRUCTION,
    } satisfies PromptSuggestionRequest;
  });
};

const ATTACHMENT_PLACEHOLDER_OPENING = ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.slice(
  0,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT.indexOf("."),
).toLowerCase();

// Suggestions insert only text. A model can echo the placeholder from any earlier upload,
// sometimes cut short, so match its opening rather than the whole string.
export function repeatsAttachmentPrompt(
  turn: Pick<ProviderAdapterTurnInput, "message" | "inlineContextLength">,
  suggestion: string,
): boolean {
  const unprefixed = suggestion.replace(/^Ultrathink:\s*/i, "").toLowerCase();
  if (unprefixed.startsWith(ATTACHMENT_PLACEHOLDER_OPENING)) return true;
  return (
    turn.message.attachments.length > 0 &&
    turn.message.text.slice(turn.inlineContextLength).trim().toLowerCase() ===
      suggestion.toLowerCase()
  );
}

/** The trimmed suggestion to offer after `turn`, or null when it is not worth offering. */
export function offerablePromptSuggestion(
  turn: Pick<ProviderAdapterTurnInput, "message" | "inlineContextLength"> & {
    readonly appThread: Parameters<typeof isMainThread>[0];
  },
  suggestion: string,
): string | null {
  const text = suggestion.trim();
  // Only main threads get suggestions. Delegated completion wakes and PR watch updates
  // arrive as user input, so a prediction can imitate one even after a human turn.
  if (
    !/[\p{L}\p{N}]/u.test(text) ||
    !isMainThread(turn.appThread) ||
    text.startsWith("Delegated task") ||
    /^Update on pull request #\d+(?: \(|[,:])/i.test(text) ||
    repeatsAttachmentPrompt(turn, text)
  ) {
    return null;
  }
  return text;
}

/**
 * Runs at most one prediction per thread in `scope`. A newer turn's prediction interrupts the
 * one it supersedes. Pass null to cancel it when the new turn needs no prediction.
 */
export const makeLatestPromptSampler = (scope: Scope.Scope, failureLog: string) => {
  const running = new Map<string, Fiber.Fiber<void>>();
  return Effect.fnUntraced(function* <E>(threadId: string, sample: Effect.Effect<void, E> | null) {
    const previous = running.get(threadId);
    if (previous !== undefined) yield* Fiber.interrupt(previous).pipe(Effect.forkDetach);
    if (sample === null) return;
    const fiber: Fiber.Fiber<void> = yield* sample.pipe(
      // Provider errors can carry response text, so only the tag is logged.
      Effect.catchCause((cause) => Effect.logDebug(failureLog, { error: causeErrorTag(cause) })),
      Effect.ensuring(
        Effect.sync(() => {
          if (running.get(threadId) === fiber) running.delete(threadId);
        }),
      ),
      // Adapters start predictions while settling a turn, often inside uninterruptible regions.
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    running.set(threadId, fiber);
  });
};
