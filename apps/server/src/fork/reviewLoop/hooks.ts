import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ServerSettingsService } from "../../serverSettings.ts";
import { type ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";

export const DEFAULT_REVIEW_APPROVE_SCORE = 4;

const defaultStopInstruction =
  "This reviewer's rounds on the change are over. Decide yourself: fix the findings that hold up and land, or rethink the change toward a simpler, more robust approach, reimplement it, and review it with new reviewers.";
const isReviewRefusal = Schema.is(ForkRefusal);

export const makeReviewLoopHooks = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const store = yield* ForkReadModel;
  const check = Effect.fn("ReviewLoop.check")(function* (
    threadId: ThreadId | null,
    profile: string | undefined,
    parentThreadId: ThreadId | null,
  ) {
    if (threadId === null || profile === undefined || parentThreadId === null) return;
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
    if (reason === undefined) return;
    return yield* new ForkRefusal({
      message: `REVIEW STOP: ${reason}. ${limits.stopInstruction ?? defaultStopInstruction}`,
    });
  });
  const guard = (effect: Effect.Effect<void, Error>) =>
    effect.pipe(
      Effect.mapError((error) =>
        isReviewRefusal(error)
          ? error
          : new ForkRefusal({ message: `Unable to check the review loop: ${error.message}` }),
      ),
    );
  return {
    beforeAgentRun: ({ targetThreadId, profile, parentThreadId }) =>
      guard(check(targetThreadId, profile, parentThreadId)),
    beforeQueuedDelivery: ({ threadId, creationSource, reason }) =>
      creationSource !== "mcp" || reason !== "declinedSteer"
        ? Effect.void
        : guard(
            store
              .thread(threadId)
              .pipe(
                Effect.flatMap(({ profile, parentThreadId }) =>
                  check(threadId, profile, parentThreadId),
                ),
              ),
          ),
    runtimeInstructions: () => Effect.undefined,
  } satisfies Pick<
    ForkHooks["Service"],
    "beforeAgentRun" | "beforeQueuedDelivery" | "runtimeInstructions"
  >;
});
