import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect, it } from "@effect/vitest";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { ForkReadModel, type ProfileRunOutcome } from "../ReadModel.ts";
import { mockReadModel } from "../testkit/mock-read-model.ts";
import { layerWithReadModel } from "../live.ts";

const parent = ThreadId.make("parent-thread");
const instance = ProviderInstanceId.make("antigravity");
const start = DateTime.makeUnsafe("2026-12-09T00:00:00.000Z");
const at = (minutes: number) => DateTime.add(start, { minutes });
const failed = (
  minutes: number,
  failure: Partial<NonNullable<ProfileRunOutcome["failure"]>> = {},
): ProfileRunOutcome => ({
  status: "failed",
  at: at(minutes),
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
  at: at(minutes),
  failure: undefined,
});
/** Runs the live fork hooks at `minutes` after the start against outcomes listed newest first. */
function withHooks<A, E>(
  outcomes: ReadonlyArray<ProfileRunOutcome>,
  minutes: number,
  use: (hooks: ForkHooks["Service"]) => Effect.Effect<A, E>,
  activeAt?: number,
) {
  const layer = Layer.mergeAll(
    Layer.succeed(
      ForkReadModel,
      mockReadModel({
        runs: [],
        profileOutcomes: outcomes,
        ...(activeAt === undefined ? {} : { latestActiveAt: at(activeAt) }),
        thread: {
          profile: "reviewer-neon",
          parentThreadId: parent,
          providerInstanceId: instance,
          model: "gemini",
        },
      }),
    ),
    ServerSettingsService.layerTest({}),
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(minutes)));
    return yield* use(yield* ForkHooks);
  }).pipe(Effect.provide(layerWithReadModel.pipe(Layer.provideMerge(layer))));
}

const reason = (outcomes: ReadonlyArray<ProfileRunOutcome>, minutes: number, activeAt?: number) =>
  withHooks(
    outcomes,
    minutes,
    (hooks) =>
      hooks.profileUnavailable!({
        profile: "reviewer-neon",
        providerInstanceId: instance,
        model: "gemini",
      }),
    activeAt,
  );

describe("makeProfileCooldownHooks", () => {
  it.effect("holds a profile for one minute after a provider failure, then lets one run try", () =>
    Effect.gen(function* () {
      expect(yield* reason([failed(0)], 0.5)).toBe(
        "Its last run on antigravity failed with provider errors, the newest at 2026-12-09T00:00:00.000Z: Internal error encountered. It can try again at 2026-12-09T00:01:00.000Z.",
      );
      expect(yield* reason([failed(0)], 1)).toBeUndefined();
      expect(yield* reason([failed(0)], 2, 1)).toContain(
        "A newer run is checking whether it works again.",
      );
      expect(yield* reason([completed(2), failed(0)], 3, 1)).toBeUndefined();
      expect(yield* reason([failed(0)], 2, -1)).toBeUndefined();
    }),
  );

  it.effect("doubles the wait with each provider failure in a row, up to 30 minutes", () =>
    Effect.gen(function* () {
      const three = [failed(10), failed(5), failed(0)];
      expect(yield* reason(three, 13.9)).toContain("last 3 runs on antigravity failed");
      expect(yield* reason(three, 14)).toBeUndefined();
      const six = [50, 40, 30, 20, 10, 0].map((minutes) => failed(minutes));
      expect(yield* reason(six, 79.9)).toContain("try again at 2026-12-09T01:20:00.000Z");
      expect(yield* reason(six, 80)).toBeUndefined();
    }),
  );

  it.effect("ends the streak at the newest completed run", () =>
    Effect.gen(function* () {
      expect(yield* reason([completed(1), failed(0)], 1.5)).toBeUndefined();
      expect(yield* reason([failed(2), completed(1), failed(0)], 2.5)).toContain(
        "last run on antigravity failed",
      );
    }),
  );

  it.effect("waits for a usage limit's reset and skips failures that are not provider errors", () =>
    Effect.gen(function* () {
      const limited = failed(0, { class: "usage_limit", resetAt: "2026-12-09T02:00:00.000Z" });
      expect(yield* reason([limited], 119)).toContain("try again at 2026-12-09T02:00:00.000Z");
      expect(yield* reason([limited], 120)).toBeUndefined();
      const request = failed(1, { class: "validation_error" });
      const unrecorded: ProfileRunOutcome = { ...failed(2), failure: undefined };
      expect(yield* reason([request, unrecorded], 2.5)).toBeUndefined();
      expect(yield* reason([unrecorded, request, failed(0)], 2.5)).toBeUndefined();
      expect(yield* reason([unrecorded, request, failed(2)], 2.5)).toContain("last run on");
    }),
  );

  it.effect("refuses a message to an existing child only while its profile is unavailable", () =>
    Effect.gen(function* () {
      const send = (
        outcomes: ReadonlyArray<ProfileRunOutcome>,
        minutes: number,
        kind: "send" | "delegateReuse" = "send",
        profile: string | null = "reviewer-neon",
      ) =>
        withHooks(outcomes, minutes, (hooks) =>
          Effect.result(
            hooks.beforeAgentRun({
              kind,
              targetThreadId: ThreadId.make("child-thread"),
              parentThreadId: parent,
              ...(profile === null ? {} : { profile }),
            }),
          ).pipe(
            Effect.map((result) => (Result.isFailure(result) ? result.failure.message : undefined)),
          ),
        );
      expect(yield* send([failed(0)], 0.5)).toMatch(
        /^PROFILE UNAVAILABLE: reviewer-neon cannot take this message on its own model\. Its last run on antigravity failed .* Start a new delegate_task for this work instead, which T3 runs on the next available model\.$/,
      );
      expect(yield* send([failed(0)], 1)).toBeUndefined();
      expect(yield* send([failed(0)], 0.5, "delegateReuse")).toBeUndefined();
      expect(yield* send([failed(0)], 0.5, "send", null)).toBeUndefined();
    }),
  );
});
