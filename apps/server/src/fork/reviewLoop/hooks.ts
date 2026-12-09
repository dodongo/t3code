import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ServerSettingsService } from "../../serverSettings.ts";
import { type ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";

export const DEFAULT_REVIEW_APPROVE_SCORE = 4;

const defaultStopInstruction =
  "This reviewer's rounds on the change are over. Decide yourself: fix the findings that hold up and land, or rethink the change toward a simpler, more robust approach, reimplement it, and review it with new reviewers.";
const questionsNote = "You can still ask this reviewer questions with t3_thread_send.";
const recentReviewRunLimit = 50;
const isReviewRefusal = Schema.is(ForkRefusal);

/** Refuses a new review task once a reviewer's verdicts use up its rounds; follow-up messages still reach it. */
export const makeReviewLoopHooks = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const store = yield* ForkReadModel;
  return {
    beforeAgentRun: Effect.fn("ReviewLoop.beforeAgentRun")(
      function* ({ kind, targetThreadId, profile, parentThreadId }) {
        if (kind !== "delegateReuse" && kind !== "delegateReplace") return;
        if (profile === undefined || parentThreadId === null) return;
        const { delegation } = yield* settings.getSettings;
        const limits = delegation.profiles[profile]?.reviewLoop;
        if (limits === undefined) return;
        const approveScore = limits.approveScore ?? DEFAULT_REVIEW_APPROVE_SCORE;
        const completed = yield* store.completedReviewRuns(targetThreadId, recentReviewRunLimit);
        if (completed.length < Math.min(limits.maxRounds, limits.maxLowScores)) return;
        const replies = yield* store.finalReplies(targetThreadId, completed);
        const scores: Array<number> = [];
        for (const text of replies) {
          const header =
            /^\s*VERDICT:[ \t]+(APPROVE|CHANGES)[ \t]*\r?\nSCORE:[ \t]+([1-5])\/5[ \t]*(?:\r?\n|$)/.exec(
              text,
            );
          if (header === null) continue;
          const score = Number(header[2]);
          if (header[1] === "APPROVE" && score >= approveScore) break;
          scores.push(score);
          if (scores.length === limits.maxRounds) break;
        }
        const lowScores = scores.filter((score) => score < limits.lowScore).length;
        const reason =
          scores.length >= limits.maxRounds
            ? `${scores.length} ${scores.length === 1 ? "round" : "rounds"} without approval`
            : lowScores >= limits.maxLowScores
              ? `${lowScores} ${lowScores === 1 ? "score" : "scores"} below ${limits.lowScore}/5`
              : undefined;
        if (reason === undefined) return;
        return yield* new ForkRefusal({
          message: `REVIEW STOP: ${reason}. ${limits.stopInstruction ?? defaultStopInstruction} ${questionsNote}`,
        });
      },
      Effect.mapError((error) =>
        isReviewRefusal(error)
          ? error
          : new ForkRefusal({ message: `Unable to check the review loop: ${error.message}` }),
      ),
    ),
  } satisfies Pick<ForkHooks["Service"], "beforeAgentRun">;
});
