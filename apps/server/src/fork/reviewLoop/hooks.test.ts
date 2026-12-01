import { RunId, ThreadId } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import { describe, expect, it } from "@effect/vitest";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { mockReadModel } from "../testkit/mock-read-model.ts";
import { makeReviewLoopHooks } from "./hooks.ts";

const reviewer = ThreadId.make("reviewer-thread");
const parent = ThreadId.make("parent-thread");
const recordedAt = "2026-01-01T00:00:00.000Z";
const stamp = Date.parse(recordedAt);

function run(options: {
  readonly texts: ReadonlyArray<string>;
  readonly advisor?: "pending" | "started" | "failed-to-start";
  readonly queuedFrom?: "mcp" | "server";
  readonly writeFails?: boolean;
  readonly queuedReason?: "dispatch" | "declinedSteer";
  readonly log?: string;
  readonly maxRounds?: number;
}) {
  const findings: Array<string> = [];
  const profile = { model: "openai:replay", checkout: "shared", deniedSkills: [] } as const;
  const store = mockReadModel({
    runs: options.texts.map((text, index) => ({
      id: RunId.make(`run-${index}`),
      sequence: index + 1,
      startedAt: stamp,
      completedAt: stamp,
      text,
    })),
    ...(options.advisor === undefined ? {} : { advisor: { status: options.advisor, sequence: 3 } }),
    thread: { profile: "reviewer", parentThreadId: parent },
  });
  const layer = Layer.mergeAll(
    Layer.succeed(ForkReadModel, store),
    Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: () => Effect.succeed(options.log ?? ""),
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
  );
  return Effect.gen(function* () {
    const hooks = yield* makeReviewLoopHooks;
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
  }).pipe(Effect.provide(layer));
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
      expect((yield* run({ texts: ["SCORE: 6.9/10"], maxRounds: 3 })).message).toContain(
        "1 score below 7/10",
      );
      expect((yield* run({ texts: ["SCORE: 7.1/10"], maxRounds: 3 })).message).toBeUndefined();
    }),
  );

  it.effect.each(["pending", "failed-to-start"] as const)(
    "does not reset for an advisor that is %s",
    Effect.fnUntraced(function* (advisor) {
      expect((yield* run({ texts: ["first", "second"], advisor })).message).toMatch(/^REVIEW STOP/);
    }),
  );

  it.effect(
    "resets for an advisor that starts in the same instant at a later event sequence",
    Effect.fnUntraced(function* () {
      expect(
        (yield* run({ texts: ["first", "second"], advisor: "started" })).message,
      ).toBeUndefined();
    }),
  );

  it.effect(
    "refuses MCP queue fallback and permits server and scheduled dispatch",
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
      ).toBeUndefined();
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

  it.effect(
    "stops counting at an in-window approval",
    Effect.fnUntraced(function* () {
      const log = JSON.stringify({
        threadId: reviewer,
        verdict: "approve",
        score: 9,
        recordedAt,
      });
      expect((yield* run({ texts: ["first", "second"], log })).message).toBeUndefined();
    }),
  );
});
