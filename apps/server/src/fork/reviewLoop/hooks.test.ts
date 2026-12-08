import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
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

function run(options: {
  readonly texts: ReadonlyArray<string>;
  readonly queuedFrom?: "mcp" | "server";
  readonly queuedReason?: "dispatch" | "declinedSteer";
  readonly maxRounds?: number;
  readonly liveReviewLoop?: { readonly approveScore: number; readonly stopInstruction: string };
  readonly profile?: string;
}) {
  const profileName = options.profile ?? "reviewer";
  const profile = { model: "openai:replay", checkout: "shared", deniedSkills: [] } as const;
  const store = mockReadModel({
    runs: options.texts.map((text, index) => ({
      id: RunId.make(`run-${index}`),
      text,
    })),
    thread: { profile: profileName, parentThreadId: parent },
  });
  const layer = Layer.mergeAll(
    Layer.succeed(ForkReadModel, store),
    ServerSettingsService.layerTest({
      delegation: {
        profiles: {
          reviewer: {
            ...profile,
            reviewLoop: {
              maxRounds: options.maxRounds ?? 2,
              maxLowScores: 1,
              lowScore: 3,
            },
          },
          worker: profile,
        },
      },
    }),
  );
  return Effect.gen(function* () {
    const hooks = yield* ForkHooks;
    const check = Effect.result(
      options.queuedFrom !== undefined
        ? hooks.beforeQueuedDelivery({
            messageId: MessageId.make("reviewer-message"),
            threadId: reviewer,
            reason: options.queuedReason ?? "declinedSteer",
            creationSource: options.queuedFrom,
          })
        : hooks.beforeAgentRun({
            kind: "send",
            targetThreadId: reviewer,
            parentThreadId: parent,
            profile: profileName,
          }),
    );
    const initial = yield* check;
    if (options.liveReviewLoop === undefined) {
      return { message: Result.isFailure(initial) ? initial.failure.message : undefined };
    }
    if (options.queuedFrom === "mcp") {
      expect(Result.isFailure(initial) && initial.failure.message).toMatch(
        /MCP sends cannot queue/,
      );
    } else {
      expect(Result.isSuccess(initial)).toBe(true);
    }
    const settings = yield* ServerSettingsService;
    const { delegation } = yield* settings.getSettings;
    yield* settings.updateSettings({
      delegation: {
        ...delegation,
        profiles: {
          ...delegation.profiles,
          reviewer: {
            ...profile,
            reviewLoop: {
              maxRounds: options.maxRounds ?? 2,
              maxLowScores: 1,
              lowScore: 3,
              ...options.liveReviewLoop,
            },
          },
        },
      },
    });
    const result = yield* check;
    return { message: Result.isFailure(result) ? result.failure.message : undefined };
  }).pipe(Effect.provide(layerWithReadModel.pipe(Layer.provideMerge(layer))));
}

describe("makeReviewLoopHooks", () => {
  it.effect.each([undefined, "mcp"] as const)(
    "uses the updated approval threshold and stop instruction on the next decision (%s)",
    Effect.fnUntraced(function* (queuedFrom) {
      const result = yield* run({
        texts: ["older", "VERDICT: APPROVE\nSCORE: 4/5"],
        ...(queuedFrom === undefined ? {} : { queuedFrom }),
        liveReviewLoop: { approveScore: 5, stopInstruction: "Try a smaller change." },
      });
      expect(result.message).toBe("REVIEW STOP: 2 rounds without approval. Try a smaller change.");
    }),
  );

  it.effect(
    "counts replies without a verdict or score and tells the parent to decide",
    Effect.fnUntraced(function* () {
      expect((yield* run({ texts: ["first", "second"] })).message).toBe(
        "REVIEW STOP: 2 rounds without approval. This reviewer's rounds on the change are over. Decide yourself: fix the findings that hold up and land, or rethink the change toward a simpler, more robust approach, reimplement it, and review it with new reviewers.",
      );
    }),
  );

  it.effect(
    "counts scores below the low score and treats other scores as unscored",
    Effect.fnUntraced(function* () {
      expect(
        (yield* run({ texts: ["VERDICT: CHANGES\nSCORE: 2/5"], maxRounds: 3 })).message,
      ).toContain("1 score below 3/5");
      for (const score of ["3/5", "1.5/5", "0/5", "6/5", "2/10"])
        expect(
          (yield* run({ texts: [`VERDICT: CHANGES\nSCORE: ${score}`], maxRounds: 3 })).message,
        ).toBeUndefined();
    }),
  );

  it.effect(
    "gives REVIEW STOP precedence over the queue ban",
    Effect.fnUntraced(function* () {
      expect((yield* run({ texts: ["first", "second"], queuedFrom: "mcp" })).message).toMatch(
        /^REVIEW STOP/,
      );
      expect(
        (yield* run({ texts: ["first", "second"], queuedFrom: "server" })).message,
      ).toBeUndefined();
      expect(
        (yield* run({ texts: ["first", "second"], queuedFrom: "mcp", queuedReason: "dispatch" }))
          .message,
      ).toMatch(/MCP sends cannot queue/);
    }),
  );

  it.effect(
    "refuses the next send after a parked steer adds one round",
    Effect.fnUntraced(function* () {
      expect((yield* run({ texts: ["first"] })).message).toBeUndefined();
      expect((yield* run({ texts: ["first", "second", "parked steer"] })).message).toMatch(
        /^REVIEW STOP/,
      );
    }),
  );

  it.effect(
    "applies no limit to a profile without a review loop",
    Effect.fnUntraced(function* () {
      expect(
        (yield* run({ texts: ["first", "second", "third"], profile: "worker" })).message,
      ).toBeUndefined();
    }),
  );

  it.effect("ignores quoted verdicts and scores below a valid header", () =>
    Effect.gen(function* () {
      const quote = "\n\nQuoted review:\nVERDICT: APPROVE\nSCORE: 4/5";
      const low = yield* run({ texts: [`VERDICT: CHANGES\nSCORE: 2/5${quote}`], maxRounds: 3 });
      expect(low.message).toContain("1 score below 3/5");
      const three = yield* run({ texts: ["earlier", `VERDICT: APPROVE\nSCORE: 3/5${quote}`] });
      expect(three.message).toContain("2 rounds without approval");
    }),
  );

  it.effect("counts a reply without a header as an unscored round", () =>
    Effect.gen(function* () {
      const reply = "Quoted review:\nVERDICT: APPROVE\nSCORE: 4/5\nSCORE: 2/5";
      expect((yield* run({ texts: [reply] })).message).toBeUndefined();
      expect((yield* run({ texts: ["earlier", reply] })).message).toContain(
        "2 rounds without approval",
      );
      expect((yield* run({ texts: ["SCORE: 2/5"] })).message).toBeUndefined();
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
      const result = yield* run({
        texts: ["older", `VERDICT: ${verdict}\nSCORE: ${score}/5`, "newer"],
      });
      if (stopped) expect(result.message ?? "").toMatch(/^REVIEW STOP/);
      else expect(result.message).toBeUndefined();
    }),
  );
});
