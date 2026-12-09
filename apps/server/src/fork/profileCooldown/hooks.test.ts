import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "@effect/vitest";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { ForkReadModel, type ProfileRunOutcome } from "../ReadModel.ts";
import { mockReadModel } from "../testkit/mock-read-model.ts";
import { layerWithReadModel } from "../live.ts";

const parent = ThreadId.make("parent-thread");
const start = DateTime.makeUnsafe("2026-12-09T00:00:00.000Z");
const at = (minutes: number) => DateTime.add(start, { minutes });
const failed = (
  minutes: number,
  failure: Partial<NonNullable<ProfileRunOutcome["failure"]>> = {},
): ProfileRunOutcome => ({
  status: "failed",
  completedAt: at(minutes),
  failure: {
    class: "provider_error",
    message: "Internal error encountered.",
    code: null,
    retryable: true,
    ...failure,
  },
});
const completed = (minutes: number): ProfileRunOutcome => ({
  status: "completed",
  completedAt: at(minutes),
  failure: undefined,
});

/** What the hook answers at `minutes` after the start for runs listed newest first. */
function refusal(
  outcomes: ReadonlyArray<ProfileRunOutcome>,
  minutes: number,
  input: { readonly profile?: string | undefined; readonly parentThreadId?: ThreadId | null } = {},
) {
  const layer = Layer.mergeAll(
    Layer.succeed(ForkReadModel, mockReadModel({ runs: [], profileOutcomes: outcomes })),
    ServerSettingsService.layerTest({}),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(minutes)));
    const hooks = yield* ForkHooks;
    const result = yield* Effect.result(
      hooks.beforeAgentRun({
        kind: "delegateReplace",
        targetThreadId: ThreadId.make("child-thread"),
        parentThreadId: input.parentThreadId === undefined ? parent : input.parentThreadId,
        ...("profile" in input && input.profile === undefined
          ? {}
          : { profile: input.profile ?? "reviewer-neon" }),
      }),
    );
    return Result.isFailure(result) ? result.failure.message : undefined;
  }).pipe(Effect.provide(layerWithReadModel.pipe(Layer.provideMerge(layer))));
}

describe("makeProfileCooldownHooks", () => {
  it.effect(
    "refuses a profile for one minute after a provider failure, then lets one run try",
    () =>
      Effect.gen(function* () {
        expect(yield* refusal([failed(0)], 0.5)).toBe(
          "PROFILE UNAVAILABLE: reviewer-neon's last run failed with provider errors, the newest at 2026-12-09T00:00:00.000Z: Internal error encountered. T3 lets its next run start at 2026-12-09T00:01:00.000Z. Continue without this profile and report it as unavailable.",
        );
        expect(yield* refusal([failed(0)], 1)).toBeUndefined();
      }),
  );

  it.effect("doubles the cooldown with each provider failure in a row, up to 30 minutes", () =>
    Effect.gen(function* () {
      const three = [failed(10), failed(5), failed(0)];
      expect(yield* refusal(three, 13.9)).toContain("last 3 runs failed");
      expect(yield* refusal(three, 14)).toBeUndefined();
      const six = [50, 40, 30, 20, 10, 0].map((minutes) => failed(minutes));
      expect(yield* refusal(six, 79.9)).toContain("next run start at 2026-12-09T01:20:00.000Z");
      expect(yield* refusal(six, 80)).toBeUndefined();
    }),
  );

  it.effect("ends the streak at the newest completed run", () =>
    Effect.gen(function* () {
      expect(yield* refusal([completed(1), failed(0)], 1.5)).toBeUndefined();
      expect(yield* refusal([failed(2), completed(1), failed(0)], 2.5)).toContain(
        "last run failed",
      );
    }),
  );

  it.effect("waits for a usage limit's reset and skips failures that are not provider errors", () =>
    Effect.gen(function* () {
      const limited = failed(0, { class: "usage_limit", resetAt: "2026-12-09T02:00:00.000Z" });
      expect(yield* refusal([limited], 119)).toContain(
        "next run start at 2026-12-09T02:00:00.000Z",
      );
      expect(yield* refusal([limited], 120)).toBeUndefined();
      const request = failed(1, { class: "validation_error" });
      const unrecorded: ProfileRunOutcome = { ...failed(2), failure: undefined };
      expect(yield* refusal([request, unrecorded], 2.5)).toBeUndefined();
      expect(yield* refusal([unrecorded, request, failed(0)], 2.5)).toBeUndefined();
      expect(yield* refusal([unrecorded, request, failed(2)], 2.5)).toContain("last run failed");
    }),
  );

  it.effect("checks only delegated runs with a profile", () =>
    Effect.gen(function* () {
      expect(yield* refusal([failed(0)], 0.5, { parentThreadId: null })).toBeUndefined();
      expect(yield* refusal([failed(0)], 0.5, { profile: undefined })).toBeUndefined();
    }),
  );
});
