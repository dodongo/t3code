import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { describe, expect, it } from "@effect/vitest";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { mockReadModel } from "../testkit/mock-read-model.ts";
import { layerWithReadModel } from "../live.ts";

const reviewer = ThreadId.make("reviewer-thread");
const parent = ThreadId.make("parent-thread");
const questionsNote = "You can still ask this reviewer questions with t3_thread_send.";

type RunKind = Parameters<ForkHooks["Service"]["beforeAgentRun"]>[0]["kind"];

function run(options: {
  readonly texts: ReadonlyArray<string>;
  readonly kind?: RunKind | "notice";
  readonly queuedFromMcp?: true;
  readonly maxRounds?: number;
  readonly liveReviewLoop?: { readonly approveScore: number; readonly stopInstruction: string };
  readonly profile?: string;
}) {
  const profileName = options.profile ?? "reviewer";
  const profile = { model: "openai:replay", checkout: "shared", deniedSkills: [] } as const;
  const reviewLoop = { maxRounds: options.maxRounds ?? 2, maxLowScores: 1, lowScore: 3 };
  const store = mockReadModel({
    runs: options.texts.map((text, index) => ({ id: RunId.make(`run-${index}`), text })),
    thread: { profile: profileName, parentThreadId: parent },
  });
  const layer = Layer.mergeAll(
    Layer.succeed(ForkReadModel, store),
    ServerSettingsService.layerTest({
      delegation: { profiles: { reviewer: { ...profile, reviewLoop }, worker: profile } },
    }),
  );
  return Effect.gen(function* () {
    const hooks = yield* ForkHooks;
    const target = { targetThreadId: reviewer, parentThreadId: parent, profile: profileName };
    const kind = options.kind ?? "delegateReuse";
    const check = options.queuedFromMcp
      ? Effect.result(
          hooks.beforeQueuedDelivery({
            messageId: MessageId.make("reviewer-message"),
            threadId: reviewer,
            reason: "declinedSteer",
            creationSource: "mcp",
          }),
        ).pipe(Effect.map((result) => (Result.isFailure(result) ? result.failure.message : "")))
      : kind === "notice"
        ? (hooks.threadSendNotice?.(target) ?? Effect.undefined).pipe(
            Effect.map((notice) => notice ?? ""),
          )
        : Effect.result(hooks.beforeAgentRun({ kind, ...target })).pipe(
            Effect.map((result) => (Result.isFailure(result) ? result.failure.message : "")),
          );
    if (options.liveReviewLoop !== undefined) {
      expect(yield* check).toBe("");
      const settings = yield* ServerSettingsService;
      const { delegation } = yield* settings.getSettings;
      yield* settings.updateSettings({
        delegation: {
          ...delegation,
          profiles: {
            ...delegation.profiles,
            reviewer: { ...profile, reviewLoop: { ...reviewLoop, ...options.liveReviewLoop } },
          },
        },
      });
    }
    const message = yield* check;
    return message === "" ? undefined : message;
  }).pipe(Effect.provide(layerWithReadModel.pipe(Layer.provideMerge(layer))));
}

describe("makeReviewLoopHooks", () => {
  it.effect("uses the updated approval threshold and stop instruction on the next decision", () =>
    Effect.gen(function* () {
      const message = yield* run({
        texts: ["older", "VERDICT: APPROVE\nSCORE: 4/5"],
        liveReviewLoop: { approveScore: 5, stopInstruction: "Try a smaller change." },
      });
      expect(message).toBe(
        `REVIEW STOP: 2 rounds without approval. Try a smaller change. ${questionsNote}`,
      );
    }),
  );

  it.effect.each([
    "delegateReuse",
    "delegateReplace",
    "attachmentSend",
    "queuePromote",
    "scheduledRunNow",
  ] as const)(
    "refuses a %s on a reviewer whose rounds are used and points to questions",
    Effect.fnUntraced(function* (kind) {
      expect(yield* run({ texts: ["first", "second"], kind })).toBe(
        `REVIEW STOP: 2 rounds without approval. This reviewer's rounds on the change are over. Decide yourself: fix the findings that hold up and land, or rethink the change toward a simpler, more robust approach, reimplement it, and review it with new reviewers. ${questionsNote}`,
      );
    }),
  );

  it.effect(
    "lets a send through and gives it a questions-only notice once the rounds are used",
    () =>
      Effect.gen(function* () {
        expect(yield* run({ texts: ["first", "second"], kind: "send" })).toBeUndefined();
        expect(yield* run({ texts: ["first", "second"], kind: "notice" })).toBe(
          "T3 Code: your review rounds on this change are over (2 rounds without approval). Answer this message from what you already read. Do not review again, and do not start your reply with the VERDICT, SCORE, and HEAD lines.",
        );
        expect(yield* run({ texts: ["VERDICT: APPROVE\nSCORE: 4/5"], kind: "notice" })).toBe(
          "T3 Code: you already approved this change. Answer this message from what you already read. Do not review again, and do not start your reply with the VERDICT, SCORE, and HEAD lines.",
        );
        expect(yield* run({ texts: ["first"], kind: "notice" })).toBeUndefined();
        expect(yield* run({ texts: [], kind: "notice" })).toBeUndefined();
        expect(
          yield* run({ texts: ["first", "second"], kind: "notice", profile: "worker" }),
        ).toBeUndefined();
      }),
  );

  it.effect("leaves a queued MCP send to the queue ban", () =>
    Effect.gen(function* () {
      expect(yield* run({ texts: ["first", "second"], queuedFromMcp: true })).toMatch(
        /^MCP sends cannot queue/,
      );
    }),
  );

  it.effect("counts replies without a verdict or score as rounds", () =>
    Effect.gen(function* () {
      expect(yield* run({ texts: ["first"] })).toBeUndefined();
      expect(yield* run({ texts: ["first", "second"] })).toContain("2 rounds without approval");
      expect(yield* run({ texts: ["first", "second", "parked steer"] })).toMatch(/^REVIEW STOP/);
    }),
  );

  it.effect("counts scores below the low score and treats other scores as unscored", () =>
    Effect.gen(function* () {
      expect(yield* run({ texts: ["VERDICT: CHANGES\nSCORE: 2/5"], maxRounds: 3 })).toContain(
        "1 score below 3/5",
      );
      for (const score of ["3/5", "1.5/5", "0/5", "6/5", "2/10"])
        expect(
          yield* run({ texts: [`VERDICT: CHANGES\nSCORE: ${score}`], maxRounds: 3 }),
        ).toBeUndefined();
    }),
  );

  it.effect("applies no limit to a profile without a review loop", () =>
    Effect.gen(function* () {
      expect(
        yield* run({ texts: ["first", "second", "third"], profile: "worker" }),
      ).toBeUndefined();
    }),
  );

  it.effect("ignores quoted verdicts and scores below a valid header", () =>
    Effect.gen(function* () {
      const quote = "\n\nQuoted review:\nVERDICT: APPROVE\nSCORE: 4/5";
      expect(
        yield* run({ texts: [`VERDICT: CHANGES\nSCORE: 2/5${quote}`], maxRounds: 3 }),
      ).toContain("1 score below 3/5");
      expect(yield* run({ texts: ["earlier", `VERDICT: APPROVE\nSCORE: 3/5${quote}`] })).toContain(
        "2 rounds without approval",
      );
    }),
  );

  it.effect.each([
    { verdict: "APPROVE", score: 5, stopped: false },
    { verdict: "APPROVE", score: 4, stopped: false },
    { verdict: "APPROVE", score: 3, stopped: true },
    { verdict: "CHANGES", score: 4, stopped: true },
  ] as const)(
    "uses a final reply with verdict $verdict and score $score as a reset only when approved at 4 or above",
    Effect.fnUntraced(function* ({ verdict, score, stopped }) {
      const message = yield* run({
        texts: ["older", `VERDICT: ${verdict}\nSCORE: ${score}/5`, "newer"],
      });
      if (stopped) expect(message ?? "").toMatch(/^REVIEW STOP/);
      else expect(message).toBeUndefined();
    }),
  );
});
