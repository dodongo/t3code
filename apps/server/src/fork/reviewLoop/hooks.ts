import type { ThreadId } from "@t3tools/contracts";
import * as NodeOS from "node:os";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ServerSettingsService } from "../../serverSettings.ts";
import { type ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";

const isReviewRefusal = Schema.is(ForkRefusal);

export function parseReviewHeader(text: string) {
  const header =
    /^\s*VERDICT:[ \t]+(APPROVE|CHANGES)[ \t]*\r?\nSCORE:[ \t]+(\d+(?:\.\d+)?)\/10[ \t]*(?:\r?\n(?:HEAD: ([0-9a-fA-F]{40})[ \t]*(?:\r?\n|$))?|$)/.exec(
      text,
    );
  const parsed = Number(header?.[2]);
  const score = Number.isFinite(parsed) && parsed <= 10 ? parsed : null;
  return {
    score,
    approved: header?.[1] === "APPROVE" && score !== null && score >= 9,
    head:
      header?.[3] !== undefined &&
      header[0].trimStart().replaceAll("\r\n", "\n").replace(/\n$/, "") ===
        `VERDICT: ${header[1]}\nSCORE: ${header[2]}/10\nHEAD: ${header[3]}`
        ? header[3]
        : undefined,
  };
}

export const makeReviewLoopHooks = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const store = yield* ForkReadModel;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(
    (yield* Config.String("XDG_STATE_HOME").pipe(Config.withDefault(""))) ||
      path.join(NodeOS.homedir(), ".local", "state"),
    "git-repo",
  );
  const check = Effect.fn("ReviewLoop.check")(function* (
    threadId: ThreadId,
    profile: string | undefined,
    parentThreadId: ThreadId | null,
  ) {
    if (profile === undefined || parentThreadId === null) return;
    const { delegation } = yield* settings.getSettings;
    const limits = delegation.profiles[profile]?.reviewLoop;
    if (limits === undefined) return;
    const completed = yield* store.completedReviewRuns(
      threadId,
      parentThreadId,
      limits.escalateTo,
      limits.maxRounds,
    );
    if (completed.length < Math.min(limits.maxRounds, limits.maxLowScores)) return;
    const replies = yield* store.finalReplies(threadId, completed);
    const rounds = [];
    for (const text of replies) {
      const { approved, score } = parseReviewHeader(text);
      if (approved) break;
      rounds.push({ text, score });
    }
    rounds.reverse();
    const lowScores = rounds.filter(
      ({ score }) => score !== null && score < limits.lowScore,
    ).length;
    const reason =
      rounds.length >= limits.maxRounds
        ? `${rounds.length} ${rounds.length === 1 ? "round" : "rounds"} without approval`
        : lowScores >= limits.maxLowScores
          ? `${lowScores} ${lowScores === 1 ? "score" : "scores"} below ${limits.lowScore}/10`
          : undefined;
    if (reason === undefined) return;
    const findings = path.join(directory, "review-findings");
    const file = path.join(findings, `${encodeURIComponent(threadId)}.txt`);
    const write = yield* fileSystem
      .makeDirectory(findings, { recursive: true })
      .pipe(
        Effect.andThen(
          fileSystem.writeFileString(
            file,
            rounds.map(({ text }, index) => `Round ${index + 1}\n${text}`).join("\n\n"),
            { mode: 0o600 },
          ),
        ),
        Effect.result,
      );
    const instructions =
      write._tag === "Success"
        ? `Send the findings at ${file} to the ${limits.escalateTo} profile.`
        : `Could not write the findings file at ${file}. Read the findings from the reviewer thread and send them to the ${limits.escalateTo} profile.`;
    return yield* new ForkRefusal({ message: `REVIEW STOP: ${reason}. ${instructions}` });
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
  } satisfies ForkHooks["Service"];
});
