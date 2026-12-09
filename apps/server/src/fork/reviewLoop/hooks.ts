import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { ServerSettingsService } from "../../serverSettings.ts";
import { type ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";

export const DEFAULT_REVIEW_APPROVE_SCORE = 4;

const defaultStopInstruction =
  "This reviewer's rounds on the change are over. Decide yourself: fix the findings that hold up and land, or rethink the change toward a simpler, more robust approach, reimplement it, and review it with new reviewers.";
const questionsNote = "You can still ask this reviewer questions with t3_thread_send.";

/** Refuses new runs on a reviewer whose rounds are used, and marks a t3_thread_send to it as a question. */
export const makeReviewLoopHooks = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const store = yield* ForkReadModel;
  const stopReason = Effect.fn("ReviewLoop.stopReason")(
    function* (threadId: ThreadId, profile: string | undefined, parentThreadId: ThreadId | null) {
      if (profile === undefined || parentThreadId === null) return;
      const { delegation } = yield* settings.getSettings;
      const limits = delegation.profiles[profile]?.reviewLoop;
      if (limits === undefined) return;
      const approveScore = limits.approveScore ?? DEFAULT_REVIEW_APPROVE_SCORE;
      const completed = yield* store.completedReviewRuns(threadId, limits.maxRounds);
      if (completed.length < Math.min(limits.maxRounds, limits.maxLowScores)) return;
      const replies = yield* store.finalReplies(threadId, completed);
      const scores = [];
      for (const text of replies) {
        const header =
          /^\s*VERDICT:[ \t]+(APPROVE|CHANGES)[ \t]*\r?\nSCORE:[ \t]+([1-5])\/5[ \t]*(?:\r?\n|$)/.exec(
            text,
          );
        const score = header === null ? null : Number(header[2]);
        if (header?.[1] === "APPROVE" && score !== null && score >= approveScore) break;
        scores.push(score);
      }
      const lowScores = scores.filter((score) => score !== null && score < limits.lowScore).length;
      const reason =
        scores.length >= limits.maxRounds
          ? `${scores.length} ${scores.length === 1 ? "round" : "rounds"} without approval`
          : lowScores >= limits.maxLowScores
            ? `${lowScores} ${lowScores === 1 ? "score" : "scores"} below ${limits.lowScore}/5`
            : undefined;
      return reason === undefined
        ? undefined
        : { reason, stopInstruction: limits.stopInstruction ?? defaultStopInstruction };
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
      const stop = yield* stopReason(targetThreadId, profile, parentThreadId);
      if (stop === undefined) return;
      return yield* new ForkRefusal({
        message: `REVIEW STOP: ${stop.reason}. ${stop.stopInstruction} ${questionsNote}`,
      });
    }),
    threadSendNotice: ({ targetThreadId, profile, parentThreadId }) =>
      stopReason(targetThreadId, profile, parentThreadId).pipe(
        Effect.map((stop) =>
          stop === undefined
            ? undefined
            : `T3 Code: your review rounds on this change are over (${stop.reason}). Answer this message from what you already read. Do not review again, and do not start your reply with the VERDICT, SCORE, and HEAD lines.`,
        ),
      ),
  } satisfies Pick<ForkHooks["Service"], "beforeAgentRun" | "threadSendNotice">;
});
