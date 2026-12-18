import {
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageBudgetError,
  type UsageBudgetStatus,
  UsageBudgetWindow,
  UsageDay,
  type UsageSummary,
} from "@t3tools/contracts";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { UsageService } from "../usage/UsageService.ts";

const Limits = Schema.Struct({
  softLimitUsd: UsageBudgetWindow.fields.softLimitUsd,
  hardLimitUsd: UsageBudgetWindow.fields.hardLimitUsd,
});
const decodePolicy = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      hour: Limits,
      day: Limits,
      overrideUntil: Schema.NullOr(Schema.DateTimeUtcFromString),
    }),
  ),
);
const STDERR_DETAIL_LIMIT = 500;
const HOUR_MS = 60 * 60 * 1000;

function estimate(limits: typeof Limits.Type, summaries: readonly UsageSummary[]) {
  let costUsd = 0;
  let cached = 0;
  let input = 0;
  let incomplete = false;
  let priced = false;
  for (const summary of summaries) {
    const usage = mergeUsage(
      [{ environmentId: EnvironmentId.make("local"), label: "local", summary }],
      USAGE_CONTRACT_VERSION,
    );
    costUsd += usage.costUsd;
    cached += usage.cachedInputTokens;
    input += usage.cachedInputTokens + usage.uncachedInputTokens + usage.cacheCreationTokens;
    priced ||= usage.records > 0 && usage.costQuality.unpricedShare < 1;
    incomplete ||=
      usage.costQuality.unpricedShare > 0 ||
      usage.contractMismatches.length > 0 ||
      (summary.accessRequests?.length ?? 0) > 0 ||
      !summary.sources.some((source) => source.status === "ok") ||
      summary.sources.some(
        (source) => source.refreshing || source.status === "partial" || source.status === "failed",
      );
  }
  const window: UsageBudgetWindow = {
    ...limits,
    costUsd,
    ...(incomplete ? { coverage: priced ? "partial" : "unavailable" } : {}),
  };
  return { window, cacheHitPercent: input > 0 ? (cached / input) * 100 : null };
}

/** Apply the configured limits to the same permitted provider records shown in Usage. */
export const readUsageBudget = Effect.fn("readUsageBudget")(function* (
  command: ReadonlyArray<string>,
  readSummary: UsageService["Service"]["readSummary"],
) {
  const [program, ...args] = command;
  if (program === undefined) return null;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { stdout, stderr, exitCode } = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make(program, args, { stdin: "ignore" }));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: 3 },
      );
      return { stdout, stderr, exitCode: Number(exitCode) };
    }),
  ).pipe(
    Effect.timeout("5 seconds"),
    Effect.mapError(
      (cause) => new UsageBudgetError({ detail: `${program} did not finish`, cause }),
    ),
  );
  if (exitCode !== 0) {
    const reason = stderr.trim().slice(0, STDERR_DETAIL_LIMIT);
    return yield* new UsageBudgetError({
      detail: `${program} exited with ${exitCode}${reason === "" ? "" : `: ${reason}`}`,
    });
  }
  const policy = yield* decodePolicy(stdout).pipe(
    Effect.mapError(
      (cause) => new UsageBudgetError({ detail: `${program} printed an unknown status`, cause }),
    ),
  );
  const now = yield* DateTime.nowInCurrentZone;
  const midnight = DateTime.startOf(now, "day");
  const today = UsageDay.make(DateTime.formatIsoDate(now));
  const end = DateTime.addDuration(now, 1);
  const hourStart = DateTime.formatIso(DateTime.subtractDuration(end, HOUR_MS));
  const elapsed = DateTime.toEpochMillis(end) - DateTime.toEpochMillis(midnight);
  const hours = Math.min(24, Math.ceil(elapsed / HOUR_MS));
  const start = DateTime.subtractDuration(end, hours * HOUR_MS);
  const read = (from: DateTime.Zoned, to: DateTime.Zoned) =>
    readSummary({
      timeZone: DateTime.zoneToString(now.zone),
      sinceDay: UsageDay.make(DateTime.formatIsoDate(from)),
      untilDay: today,
      resolution: "hour",
      sinceTime: DateTime.formatIso(from),
      untilTime: DateTime.formatIso(to),
      awaitRefresh: true,
      maxStaleMs: 4_000,
    }).pipe(
      Effect.mapError((cause) => new UsageBudgetError({ detail: "usage scan failed", cause })),
    );
  const summary = yield* read(start, end);
  const { window: hour } = estimate(policy.hour, [
    { ...summary, buckets: summary.buckets.filter((bucket) => bucket.hourStart === hourStart) },
  ]);
  const daily: UsageSummary[] = [
    { ...summary, buckets: summary.buckets.filter((bucket) => bucket.day === today) },
  ];
  if (DateTime.isGreaterThan(start, midnight)) daily.push(yield* read(midnight, start));
  const { window: day, cacheHitPercent } = estimate(policy.day, daily);
  const overrideUntil =
    policy.overrideUntil !== null && DateTime.isGreaterThan(policy.overrideUntil, now)
      ? DateTime.formatIso(policy.overrideUntil)
      : null;
  const reached = (limit: "softLimitUsd" | "hardLimitUsd") =>
    [hour, day].some((window) => window[limit] !== null && window.costUsd >= window[limit]);
  return {
    state:
      overrideUntil !== null
        ? "override"
        : reached("hardLimitUsd")
          ? "hard"
          : reached("softLimitUsd")
            ? "soft"
            : "normal",
    hour,
    day: { ...day, resetsAt: DateTime.formatIso(DateTime.add(midnight, { days: 1 })) },
    overrideUntil,
    cacheHitPercent,
  } satisfies UsageBudgetStatus;
});
