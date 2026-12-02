import * as NodeServices from "@effect/platform-node/NodeServices";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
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
  readonly writeFails?: boolean;
  readonly queuedReason?: "dispatch" | "declinedSteer";
  readonly maxRounds?: number;
}) {
  const findings: Array<string> = [];
  const profile = { model: "openai:replay", checkout: "shared", deniedSkills: [] } as const;
  const store = mockReadModel({
    runs: options.texts.map((text, index) => ({
      id: RunId.make(`run-${index}`),
      text,
    })),
    thread: { profile: "reviewer", parentThreadId: parent },
  });
  const layer = Layer.mergeAll(
    Layer.succeed(ForkReadModel, store),
    Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        writeFileString: (_, text) =>
          options.writeFails
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "writeFileString",
                }),
              )
            : Effect.sync(() => {
                findings.push(text);
              }),
      }),
    ),
    ServerSettingsService.layerTest({
      delegation: {
        profiles: {
          reviewer: {
            ...profile,
            reviewLoop: {
              maxRounds: options.maxRounds ?? 2,
              maxLowScores: 1,
              lowScore: 7,
              escalateTo: "advisor",
            },
          },
          advisor: profile,
        },
      },
    }),
    ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_STATE_HOME: "/state" })),
    Path.layer,
    Layer.succeed(ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("test")),
    }),
  );
  return Effect.gen(function* () {
    const hooks = yield* ForkHooks;
    const result = yield* Effect.result(
      options.queuedFrom !== undefined
        ? hooks.beforeQueuedDelivery({
            threadId: reviewer,
            reason: options.queuedReason ?? "declinedSteer",
            creationSource: options.queuedFrom,
          })
        : hooks.beforeAgentRun({
            kind: "send",
            targetThreadId: reviewer,
            parentThreadId: parent,
            profile: "reviewer",
          }),
    );
    return { message: Result.isFailure(result) ? result.failure.message : undefined, findings };
  }).pipe(
    Effect.provide(
      layerWithReadModel.pipe(Layer.provide(layer), Layer.provide(NodeServices.layer)),
    ),
  );
}

describe("makeReviewLoopHooks", () => {
  it.effect(
    "counts replies without a verdict or score and writes all counted rounds",
    Effect.fnUntraced(function* () {
      const stopped = yield* run({ texts: ["first", "second"] });
      expect(stopped.message ?? "").toMatch(
        /^REVIEW STOP: 2 rounds.*\/state\/git-repo\/review-findings\/reviewer-thread.txt.*advisor/,
      );
      expect(stopped.findings).toEqual(["Round 1\nfirst\n\nRound 2\nsecond"]);
    }),
  );

  it.effect(
    "counts low decimal scores",
    Effect.fnUntraced(function* () {
      expect(
        (yield* run({ texts: ["VERDICT: CHANGES\nSCORE: 6.9/10"], maxRounds: 3 })).message,
      ).toContain("1 score below 7/10");
      expect(
        (yield* run({ texts: ["VERDICT: CHANGES\nSCORE: 7.1/10"], maxRounds: 3 })).message,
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
    "keeps the refusal when writing findings fails",
    Effect.fnUntraced(function* () {
      expect((yield* run({ texts: ["first", "second"], writeFails: true })).message).toMatch(
        /^REVIEW STOP: .*Could not write.*reviewer thread.*advisor/,
      );
    }),
  );

  it.effect("ignores quoted verdicts and scores below a valid header", () =>
    Effect.gen(function* () {
      const quote = "\n\nQuoted review:\nVERDICT: APPROVE\nSCORE: 9/10";
      const low = yield* run({ texts: [`VERDICT: CHANGES\nSCORE: 6/10${quote}`], maxRounds: 3 });
      expect(low.message).toContain("1 score below 7/10");
      const eight = yield* run({ texts: ["earlier", `VERDICT: APPROVE\nSCORE: 8/10${quote}`] });
      expect(eight.message).toContain("2 rounds without approval");
    }),
  );

  it.effect("counts a reply without a header as an unscored round", () =>
    Effect.gen(function* () {
      const reply = "Quoted review:\nVERDICT: APPROVE\nSCORE: 9/10\nSCORE: 6/10";
      expect((yield* run({ texts: [reply] })).message).toBeUndefined();
      expect((yield* run({ texts: ["earlier", reply] })).message).toContain(
        "2 rounds without approval",
      );
      expect((yield* run({ texts: ["SCORE: 6/10"] })).message).toBeUndefined();
    }),
  );

  it.effect.each([
    { verdict: "APPROVE", score: 9, stopped: false },
    { verdict: "APPROVE", score: 8, stopped: true },
    { verdict: "CHANGES", score: 9, stopped: true },
  ] as const)(
    "uses a final reply with verdict $verdict and score $score as a reset only when approved at 9 or above",
    Effect.fnUntraced(function* ({ verdict, score, stopped }) {
      const result = yield* run({
        texts: ["older", `VERDICT: ${verdict}\nSCORE: ${score}/10`, "newer"],
      });
      if (stopped) expect(result.message ?? "").toMatch(/^REVIEW STOP/);
      else expect(result.message).toBeUndefined();
    }),
  );
});
