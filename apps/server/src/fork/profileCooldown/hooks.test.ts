import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { applyUsageLimitsUpdate } from "@t3tools/provider-core/server/usageLimits";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it } from "@effect/vitest";
import { layerPrintingSpawner } from "../../../testkit/PrintingSpawner.ts";
import { ForkReadModel, type ProfileRunOutcome } from "../ReadModel.ts";
import { mockReadModel } from "../testkit/mock-read-model.ts";
import { makeProfileCooldownHooks } from "./hooks.ts";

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
type CooldownHooks = Effect.Success<typeof makeProfileCooldownHooks>;

/** Runs the cooldown hooks at `minutes` after the start against outcomes listed newest first. */
function withHooks<A, E, R>(
  outcomes: ReadonlyArray<ProfileRunOutcome>,
  minutes: number,
  use: (hooks: CooldownHooks) => Effect.Effect<A, E, R>,
  activeAt?: number,
  spawner = layerPrintingSpawner,
) {
  const layer = Layer.merge(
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
    spawner,
  );
  return Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(at(minutes)));
    return yield* use(yield* makeProfileCooldownHooks);
  }).pipe(Effect.provide(layer));
}

const reason = (outcomes: ReadonlyArray<ProfileRunOutcome>, minutes: number, activeAt?: number) =>
  withHooks(
    outcomes,
    minutes,
    (hooks) =>
      hooks.profileUnavailable({
        profile: "reviewer-neon",
        providerInstanceId: instance,
        model: "gemini",
      }),
    activeAt,
  );

const weekly = { id: "seven_day", kind: "weekly" as const, label: "Weekly", usedPercent: 51 };
const fable = { ...weekly, id: "seven_day_fable", label: "Fable", usedPercent: 0 };
const usage = { checkedAt: DateTime.formatIso(at(40)), windows: [weekly, fable] };
const claude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: usage.checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: usage,
};
const selection = {
  profile: "coworker",
  providerInstanceId: claude.instanceId,
  model: "claude-fable-5-2",
  provider: claude,
};
const limit = { class: "usage_limit", resetAt: DateTime.formatIso(at(120)) } as const;

describe("makeProfileCooldownHooks", () => {
  it.effect("skips only matching routes when a shared provider check fails", () =>
    withHooks([], 0, (hooks) =>
      Effect.gen(function* () {
        const targets = [
          { providerInstanceId: instance, modelPrefix: "amazon-bedrock/" },
          { providerInstanceId: claude.instanceId },
        ] as const;
        const check = (providerInstanceId: ProviderInstanceId, model: string, exit = 1) =>
          hooks.profileUnavailable({
            profile: "reviewer",
            providerInstanceId,
            model,
            preflight: { targets, command: ["print", "", "", String(exit)] },
          });
        expect(yield* check(instance, "amazon-bedrock/sol")).toContain("exit 1");
        expect(yield* check(claude.instanceId, "opus")).toContain("preflight");
        expect(yield* check(instance, "openai-codex/sol")).toBeUndefined();
        expect(
          yield* check(ProviderInstanceId.make("codex-stack"), "amazon-bedrock/sol"),
        ).toBeUndefined();
        expect(yield* check(instance, "amazon-bedrock/sol", 0)).toBeUndefined();
        expect(
          yield* hooks.profileUnavailable({
            ...selection,
            preflight: { targets, command: ["missing-probe"] },
          }),
        ).toContain("could not run");
      }),
    ),
  );
  it.effect("bounds a stalled preflight and reuses the failure for another profile", () =>
    withHooks(
      [],
      0,
      (hooks) =>
        Effect.gen(function* () {
          const check = (profile: string) =>
            hooks.profileUnavailable({
              ...selection,
              profile,
              preflight: {
                command: ["stalled"],
                targets: [{ providerInstanceId: claude.instanceId }],
              },
            });
          const checking = yield* Effect.forkChild(check("coworker"));
          yield* TestClock.adjust("7 seconds");
          expect(yield* Fiber.join(checking)).toContain("timed out");
          expect(yield* check("reviewer")).toContain("preflight");
        }),
      undefined,
      Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.never),
      ),
    ),
  );

  it.effect("lets one launch, not a capability lookup, claim a newer Claude allowance", () =>
    withHooks(
      [5, 4, 3, 2, 1, 0].map((minute) => failed(minute, limit)),
      42,
      (hooks) =>
        Effect.gen(function* () {
          const check = hooks.profileUnavailable;
          expect(yield* check(selection)).toBeUndefined();
          const retryScope = yield* Effect.scope;
          const launch = check({ ...selection, retryScope });
          const results = yield* Effect.all([launch, launch], {
            concurrency: 2,
          });
          expect(results.filter((reason) => reason === undefined)).toHaveLength(1);
          expect(results.find(Boolean)).toContain("A newer run");
          expect(yield* check({ ...selection, profile: "reviewer" })).toBeUndefined();
        }),
    ),
  );

  it.effect("holds a retry across slow preparation and releases it on abort", () =>
    withHooks([failed(5, limit)], 42, (hooks) =>
      Effect.gen(function* () {
        const check = hooks.profileUnavailable;
        yield* Effect.scopedWith((retryScope) =>
          Effect.gen(function* () {
            expect(yield* check({ ...selection, retryScope })).toBeUndefined();
            yield* TestClock.setTime(DateTime.toEpochMillis(at(45)));
            expect(yield* check(selection)).toContain("A newer run");
          }),
        );
        expect(yield* check(selection)).toBeUndefined();
      }),
    ),
  );

  it.effect("keeps the block for missing, stale, unusable or exhausted Claude allowances", () =>
    withHooks([failed(5, limit)], 42, (hooks) =>
      Effect.gen(function* () {
        const check = (provider: ServerProvider) =>
          hooks.profileUnavailable({ ...selection, provider });
        const full = { ...fable, usedPercent: 100 };
        const tick = (previous: typeof usage, usedPercent: number) =>
          applyUsageLimitsUpdate({
            previous,
            update: { windows: [{ ...fable, usedPercent }] },
            checkedAt: DateTime.formatIso(at(41)),
          })!;
        for (const usageLimits of [
          { ...usage, checkedAt: DateTime.formatIso(at(5)) },
          { ...usage, checkedAt: DateTime.formatIso(at(43)) },
          { ...usage, unavailable: { reason: "probeFailed" as const } },
          { ...usage, needsUsageAccess: true as const },
          { ...usage, windows: [weekly] },
          { ...usage, windows: [fable] },
          { ...usage, windows: [weekly, full] },
          { ...usage, windows: [{ ...weekly, usedPercent: 100 }, fable] },
          { ...usage, windows: [weekly, fable, { ...full, id: "five_hour" }] },
          tick({ ...usage, checkedAt: DateTime.formatIso(at(4)) }, 1),
          tick({ ...usage, windows: [weekly, full] }, 1),
          tick(usage, 100),
        ])
          expect(yield* check({ ...claude, usageLimits })).toContain(limit.resetAt);
        expect(
          yield* hooks.profileUnavailable({
            ...selection,
            model: "Claude-Fable-5-2",
            provider: { ...claude, usageLimits: { ...usage, windows: [weekly] } },
          }),
        ).toContain(limit.resetAt);
        expect(yield* check({ ...claude, instanceId: instance })).toContain(limit.resetAt);
        expect(yield* check({ ...claude, driver: ProviderDriverKind.make("pi") })).toContain(
          limit.resetAt,
        );
        expect(yield* check({ ...claude, usageLimits: tick(usage, 5) })).toBeUndefined();
        expect(
          yield* hooks.profileUnavailable({
            ...selection,
            model: "claude-opus-5-6",
            provider: { ...claude, usageLimits: { ...usage, windows: [weekly, full] } },
          }),
        ).toBeUndefined();
      }),
    ),
  );

  it.effect("waits for an active retry and blocks again after another limit", () =>
    Effect.gen(function* () {
      const check = (hooks: ForkHooks["Service"]) => hooks.profileUnavailable(selection);
      expect(yield* withHooks([failed(5, limit)], 80, check, 41)).toContain("A newer run");
      expect(yield* withHooks([failed(41, limit), failed(5, limit)], 80, check)).toContain(
        limit.resetAt,
      );
      expect(yield* withHooks([failed(41, limit), failed(5, limit)], 120, check)).toBeUndefined();
      expect(yield* withHooks([failed(39.5)], 40, check)).toContain("try again at");
    }),
  );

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
      expect(yield* reason([failed(0)], 45, 2)).toBeUndefined();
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
