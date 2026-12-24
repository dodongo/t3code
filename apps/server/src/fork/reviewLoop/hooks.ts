import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { ServerSettingsService } from "../../serverSettings.ts";
import { type ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";

export const DEFAULT_REVIEW_APPROVE_SCORE = 4;
export const evidenceProfile = "ft-reviewer";
export const terra = "gpt-6.1-terra";
export const bedrockTerra = `amazon-bedrock/us.openai.${terra}`;
export const finalOpus = "claude-opus-5-6";
export const isEvidenceModel = (
  selection: ModelSelection | undefined,
  preference?: number | null,
) => {
  if (selection?.options?.length !== 1) return false;
  const { instanceId, model, options } = selection;
  const effort = options[0];
  if (instanceId === "codex-stack") {
    return (
      (preference == null || preference === 0) &&
      model === terra &&
      effort?.id === "reasoningEffort" &&
      effort.value === "high"
    );
  }
  if (instanceId === "claudeAgent") {
    return (
      preference != null &&
      preference > 0 &&
      model === finalOpus &&
      effort?.id === "effort" &&
      effort.value === "high"
    );
  }
  return (
    instanceId === "pi" &&
    preference === 1 &&
    model === bedrockTerra &&
    effort?.id === "thinking" &&
    effort.value === "high"
  );
};

export const reviewBody = (text: string) =>
  text.replace(/^Requested model [^\r\n]+; the provider reported running [^\r\n]+\.\n\n/, "");

export const reviewTaskHead = (task: string) =>
  /^# Task: [^\r\n]+\r?\nHEAD: ([0-9a-fA-F]{40})(?:\r?\n|$)/.exec(task)?.[1]?.toLowerCase();

const defaultStopInstruction =
  "This reviewer's rounds on the change are over. Decide yourself: fix the findings that hold up and land, or rethink the change toward a simpler, more robust approach, reimplement it, and review it with new reviewers.";
const questionsNote = "You can still ask this reviewer questions with t3_thread_send.";

/** Refuses new runs on a reviewer whose rounds are used, and marks a t3_thread_send to it as a question. */
export const makeReviewLoopHooks = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const store = yield* ForkReadModel;
  const reviewState = Effect.fn("ReviewLoop.reviewState")(
    function* (threadId: ThreadId, profile: string | undefined, parentThreadId: ThreadId | null) {
      if (profile === undefined || parentThreadId === null) return;
      const { delegation } = yield* settings.getSettings;
      const limits = delegation.profiles[profile]?.reviewLoop;
      if (limits === undefined) return;
      const approveScore = limits.approveScore ?? DEFAULT_REVIEW_APPROVE_SCORE;
      const completed = yield* store.completedReviewRuns(threadId, Math.max(1, limits.maxRounds));
      if (completed.length === 0) return;
      const replies = yield* store.finalReplies(threadId, completed);
      const scores = [];
      let latestApproved = false;
      for (const [index, text] of replies.entries()) {
        const header =
          /^\s*VERDICT:[ \t]+(APPROVE|CHANGES)[ \t]*\r?\nSCORE:[ \t]+([1-5])\/5[ \t]*(?:\r?\n|$)/.exec(
            reviewBody(text),
          );
        const score = header === null ? null : Number(header[2]);
        if (header?.[1] === "APPROVE" && score !== null && score >= approveScore) {
          if (index === 0) latestApproved = true;
          break;
        }
        scores.push(score);
      }
      const lowScores = scores.filter((score) => score !== null && score < limits.lowScore).length;
      const reason =
        scores.length >= limits.maxRounds
          ? `${scores.length} ${scores.length === 1 ? "round" : "rounds"} without approval`
          : lowScores >= limits.maxLowScores
            ? `${lowScores} ${lowScores === 1 ? "score" : "scores"} below ${limits.lowScore}/5`
            : undefined;
      return {
        latestApproved,
        stop:
          reason === undefined
            ? undefined
            : { reason, stopInstruction: limits.stopInstruction ?? defaultStopInstruction },
      };
    },
    Effect.mapError(
      (error) => new ForkRefusal({ message: `Unable to check the review loop: ${error.message}` }),
    ),
  );
  return {
    beforeAgentRun: Effect.fn("ReviewLoop.beforeAgentRun")(function* ({
      kind,
      targetThreadId,
      profile,
      parentThreadId,
    }) {
      if (kind === "send") return;
      const stop = (yield* reviewState(targetThreadId, profile, parentThreadId))?.stop;
      if (stop === undefined) return;
      return yield* new ForkRefusal({
        message: `REVIEW STOP: ${stop.reason}. ${stop.stopInstruction} ${questionsNote}`,
      });
    }),
    threadSendNotice: ({ targetThreadId, profile, parentThreadId }) =>
      reviewState(targetThreadId, profile, parentThreadId).pipe(
        Effect.map((state) =>
          state?.stop !== undefined
            ? `T3 Code: your review rounds on this change are over (${state.stop.reason}). Answer this message from what you already read. Do not review again, and do not start your reply with the VERDICT, SCORE, and HEAD lines.`
            : state?.latestApproved
              ? "T3 Code: you already approved this change. Answer this message from what you already read. Do not review again, and do not start your reply with the VERDICT, SCORE, and HEAD lines."
              : undefined,
        ),
      ),
  } satisfies Pick<ForkHooks["Service"], "beforeAgentRun" | "threadSendNotice">;
});
