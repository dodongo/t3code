import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  USAGE_CONTRACT_VERSION,
  type UsageBucket,
  UsageDay,
  UsageReadError,
  type UsageSource,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { makeReadUsageBudget, readUsageBudget } from "./usageBudget.ts";

const STATUS = {
  state: "soft",
  hour: { costUsd: 28.5, softLimitUsd: 27, hardLimitUsd: 30 },
  day: {
    costUsd: 118.02,
    softLimitUsd: 180,
    hardLimitUsd: 200,
    resetsAt: "2026-11-19T05:00:00.000Z",
  },
  overrideUntil: null,
  cacheHitPercent: 81.4,
};

const printing = (stdout: string, exitCode = 0, stderr = "") => [
  process.execPath,
  "-e",
  `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`,
];

const source: UsageSource = {
  fingerprint: { provider: "claude", hostId: "local", resolvedHomePath: "home", volumeId: "vol" },
  status: "ok",
  scannedFiles: 1,
  skippedFiles: 0,
  malformedRecords: 0,
  distinctSessions: 1,
  message: null,
};
const bucket: UsageBucket = {
  provider: "claude",
  day: UsageDay.make("2026-11-18"),
  hourStart: "2026-11-18T17:30:00.001Z",
  sourcePath: "home",
  model: "claude-fable-5",
  totals: {
    uncachedInputTokens: 100,
    cachedInputTokens: 300,
    cacheCreationTokens: 100,
    outputTokens: 50,
    reasoningTokens: 0,
  },
  costUsd: 25,
  cacheSavingsUsd: 2,
  costSource: "modelPriced",
  records: 5,
  unpricedRecords: 0,
  sessions: 1,
};
const summary: UsageSummary = {
  contractVersion: USAGE_CONTRACT_VERSION,
  readAt: "2026-11-18T18:30:00.000Z",
  timeZone: "UTC",
  sinceDay: bucket.day,
  untilDay: bucket.day,
  buckets: [bucket],
  sources: [source],
  pricing: { status: "fresh", source: "rates", fetchedAt: null, knownModels: 1 },
  scanDurationMs: 1,
};
const command = printing(JSON.stringify(STATUS));
const noScan = () => Effect.die("Unexpected usage scan");

const read = (overrides: Partial<UsageSummary>) =>
  TestClock.setTime(Date.parse(summary.readAt)).pipe(
    Effect.andThen(readUsageBudget(command, () => Effect.succeed({ ...summary, ...overrides }))),
    DateTime.withCurrentZoneNamed("UTC"),
    Effect.provide(NodeServices.layer),
  );

describe("readUsageBudget", () => {
  it.effect("shares only concurrent budget polls with equivalent settings", () =>
    Effect.gen(function* () {
      const poll = yield* makeReadUsageBudget;
      const provider = {
        driver: ProviderDriverKind.make("codex"),
        usageAccess: "allowed",
      } as const;
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        usageBudgetCommand: command,
        providerInstances: { [ProviderInstanceId.make("codex")]: provider },
      };
      let scans = 0;
      const scan = () =>
        Effect.sync(() => {
          scans += 1;
          return summary;
        });
      const [first, second] = yield* Effect.all(
        [poll(settings, scan), poll({ ...settings, usageBudgetCommand: [...command] }, scan)],
        { concurrency: 2 },
      );
      expect(first).toEqual(second);
      expect(scans).toBe(1);
      const [, , disabled] = yield* Effect.all(
        [
          poll(settings, scan),
          poll({ ...settings, providerInstances: {} }, scan),
          poll({ ...settings, usageBudgetCommand: [] }, scan),
        ],
        { concurrency: 3 },
      );
      expect(scans).toBe(3);
      expect(disabled).toBeNull();
    }).pipe(DateTime.withCurrentZoneLocal, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses recent limits on timeout but always scans fresh spend and discards expired limits",
    () =>
      Effect.gen(function* () {
        const poll = yield* makeReadUsageBudget;
        const overrideUntil = "2026-11-18T19:00:00.000Z";
        const settings = {
          ...DEFAULT_SERVER_SETTINGS,
          usageBudgetCommand: printing(
            JSON.stringify({
              ...STATUS,
              day: { ...STATUS.day, softLimitUsd: 18, hardLimitUsd: 20 },
              overrideUntil,
            }),
          ),
        };
        const scan = () => Effect.succeed(summary);
        const stalled = poll(settings, scan).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.never),
          ),
        );
        yield* TestClock.setTime(Date.parse(summary.readAt));
        const fresh = yield* poll(settings, () => Effect.succeed({ ...summary, buckets: [] }));
        expect(fresh?.day.costUsd).toBe(0);
        expect(fresh?.overrideUntil).toBe(overrideUntil);
        const [stale] = yield* Effect.all([stalled, TestClock.adjust("5 seconds")], {
          concurrency: 2,
        });
        expect(stale?.day).toMatchObject({ costUsd: 25, hardLimitUsd: 20 });
        expect(stale?.limitsStale).toBe(true);
        expect(stale?.overrideUntil).toBeNull();
        expect(stale?.state).toBe("hard");
        expect((yield* poll(settings, scan))?.limitsStale).toBeUndefined();
        yield* TestClock.adjust("5 minutes");
        const [error] = yield* Effect.all([Effect.flip(stalled), TestClock.adjust("5 seconds")], {
          concurrency: 2,
        });
        expect(error.detail).toBe(`${process.execPath} did not finish`);
      }).pipe(DateTime.withCurrentZoneNamed("UTC"), Effect.provide(NodeServices.layer)),
  );

  it.effect("uses the command only for limits, not spend, coverage, reset or cache rate", () =>
    Effect.gen(function* () {
      expect(yield* read({})).toEqual({
        state: "normal",
        hour: { ...STATUS.hour, costUsd: 25 },
        day: { ...STATUS.day, costUsd: 25, resetsAt: "2026-11-19T00:00:00.000Z" },
        overrideUntil: null,
        cacheHitPercent: 60,
      });
    }),
  );

  it.effect("reports unpriced calls only in affected windows", () =>
    Effect.gen(function* () {
      const unpriced: UsageBucket = {
        ...bucket,
        model: "unknown",
        costSource: "unpriced",
        costUsd: 0,
        unpricedRecords: bucket.records,
      };
      const partial = yield* read({
        buckets: [bucket, { ...unpriced, hourStart: "2026-11-18T16:30:00.001Z" }],
      });
      expect(partial?.hour.coverage).toBeUndefined();
      expect(partial?.day).toMatchObject({ costUsd: 25, coverage: "partial" });
      const unknown = yield* read({ buckets: [unpriced] });
      expect(unknown?.hour.coverage).toBe("unavailable");
      expect(unknown?.day.coverage).toBe("unavailable");
    }),
  );

  it.effect("distinguishes a quiet period from unavailable, incomplete or pending scans", () =>
    Effect.gen(function* () {
      const quiet = yield* read({
        buckets: [],
        sources: [source, { ...source, status: "missing" }],
      });
      expect(quiet?.day.costUsd).toBe(0);
      expect(quiet?.day.coverage).toBeUndefined();
      expect((yield* read({ buckets: [], sources: [] }))?.day.coverage).toBe("unavailable");
      expect(
        (yield* read({ sources: [{ ...source, status: "failed" }], buckets: [] }))?.hour.coverage,
      ).toBe("unavailable");
      expect((yield* read({ sources: [{ ...source, status: "partial" }] }))?.hour.coverage).toBe(
        "partial",
      );
      expect((yield* read({ sources: [{ ...source, refreshing: true }] }))?.day.coverage).toBe(
        "partial",
      );
      const pending = yield* read({
        accessRequests: [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            provider: "codex",
            paths: [],
          },
        ],
      });
      expect(pending?.hour.coverage).toBe("partial");
    }),
  );

  it.effect("does not fall back to command spend when the native scan fails", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        readUsageBudget(command, () =>
          Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "read failed" })),
        ),
      );
      expect(error.detail).toBe("usage scan failed");
    }).pipe(DateTime.withCurrentZoneLocal, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads no budget when no command is set", () =>
    Effect.gen(function* () {
      expect(yield* readUsageBudget([], noScan)).toBeNull();
    }).pipe(DateTime.withCurrentZoneLocal, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails with the command's stderr when it exits with an error", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        readUsageBudget(printing("", 1, "config is invalid\n"), noScan),
      );
      expect(error.detail).toBe(`${process.execPath} exited with 1: config is invalid`);
    }).pipe(DateTime.withCurrentZoneLocal, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails when the command prints an unknown status", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(readUsageBudget(printing(`{"state":"calm"}`), noScan));
      expect(error.detail).toBe(`${process.execPath} printed an unknown status`);
    }).pipe(DateTime.withCurrentZoneLocal, Effect.provide(NodeServices.layer)),
  );
});
