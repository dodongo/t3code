import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { USAGE_CONTRACT_VERSION, UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import {
  UsageBudgetError,
  type UsageBudgetStatus,
  UsageBudgetWindow,
} from "@t3tools/contracts/usageBudget";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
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
type RecentLimits = {
  command: ReadonlyArray<string>;
  saved?: { expiresAt: number; hour: typeof Limits.Type; day: typeof Limits.Type };
};
const STDERR_DETAIL_LIMIT = 500;
const HOUR_MS = 60 * 60 * 1000;

function estimate(limits: typeof Limits.Type, summary: UsageSummary) {
  const usage = mergeUsage(
    [{ environmentId: EnvironmentId.make("local"), label: "local", summary }],
    USAGE_CONTRACT_VERSION,
  );
  const cached = usage.cachedInputTokens;
  const input = cached + usage.uncachedInputTokens + usage.cacheCreationTokens;
  const priced = usage.records > 0 && usage.costQuality.unpricedShare < 1;
  const incomplete =
    usage.costQuality.unpricedShare > 0 ||
    usage.contractMismatches.length > 0 ||
    (summary.accessRequests?.length ?? 0) > 0 ||
    !summary.sources.some((source) => source.status === "ok") ||
    summary.sources.some(
      (source) => source.refreshing || source.status === "partial" || source.status === "failed",
    );
  const window: UsageBudgetWindow = {
    ...limits,
    costUsd: usage.costUsd,
    ...(incomplete ? { coverage: priced ? "partial" : "unavailable" } : {}),
  };
  return { window, cacheHitPercent: input > 0 ? (cached / input) * 100 : null };
}

/** Apply the configured limits to the same permitted provider records shown in Usage. */
export const readUsageBudget = Effect.fn("readUsageBudget")(function* (
  command: ReadonlyArray<string>,
  readSummary: UsageService["Service"]["readSummary"],
  recent: RecentLimits = { command },
) {
  const [program, ...args] = command;
  if (program === undefined) return null;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const result = yield* Effect.scoped(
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
    Effect.timeoutOption("5 seconds"),
    Effect.mapError(
      (cause) => new UsageBudgetError({ detail: `${program} did not finish`, cause }),
    ),
  );
  const checkedAt = yield* Clock.currentTimeMillis;
  let policy;
  if (Option.isNone(result)) {
    if (!recent.saved || checkedAt >= recent.saved.expiresAt) {
      return yield* new UsageBudgetError({ detail: `${program} did not finish` });
    }
    policy = { ...recent.saved, overrideUntil: null };
  } else {
    const { stdout, stderr, exitCode } = result.value;
    delete recent.saved;
    if (exitCode !== 0) {
      const reason = stderr.trim().slice(0, STDERR_DETAIL_LIMIT);
      return yield* new UsageBudgetError({
        detail: `${program} exited with ${exitCode}${reason === "" ? "" : `: ${reason}`}`,
      });
    }
    policy = yield* decodePolicy(stdout).pipe(
      Effect.mapError(
        (cause) => new UsageBudgetError({ detail: `${program} printed an unknown status`, cause }),
      ),
    );
    recent.saved = { expiresAt: checkedAt + 5 * 60_000, hour: policy.hour, day: policy.day };
  }
  const now = yield* DateTime.nowInCurrentZone;
  const midnight = DateTime.startOf(now, "day");
  const today = UsageDay.make(DateTime.formatIsoDate(now));
  const end = DateTime.addDuration(now, 1);
  const hourStart = DateTime.formatIso(DateTime.subtractDuration(end, HOUR_MS));
  const elapsed = DateTime.toEpochMillis(end) - DateTime.toEpochMillis(midnight);
  const start = DateTime.subtractDuration(end, Math.ceil(elapsed / HOUR_MS) * HOUR_MS);
  const summary = yield* readSummary(
    {
      timeZone: DateTime.zoneToString(now.zone),
      sinceDay: UsageDay.make(DateTime.formatIsoDate(start)),
      untilDay: today,
      resolution: "hour",
      sinceTime: DateTime.formatIso(start),
      untilTime: DateTime.formatIso(end),
      awaitRefresh: true,
    },
    "budget",
  ).pipe(Effect.mapError((cause) => new UsageBudgetError({ detail: "usage scan failed", cause })));
  const { window: hour } = estimate(policy.hour, {
    ...summary,
    buckets: summary.buckets.filter((bucket) => bucket.hourStart === hourStart),
  });
  const { window: day, cacheHitPercent } = estimate(policy.day, {
    ...summary,
    buckets: summary.buckets.filter((bucket) => bucket.day === today),
  });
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
    ...(Option.isNone(result) ? { limitsStale: true } : {}),
    cacheHitPercent,
  } satisfies UsageBudgetStatus;
});

export const makeReadUsageBudget = Effect.gen(function* () {
  type ReadSummary = UsageService["Service"]["readSummary"];
  let recent: RecentLimits = { command: [] };
  const inFlight = yield* Cache.make({
    capacity: 1,
    timeToLive: 0,
    requireServicesAt: "lookup",
    lookup: ({ settings, readSummary }: { settings: ServerSettings; readSummary: ReadSummary }) => {
      const command = settings.usageBudgetCommand;
      if (
        command.length !== recent.command.length ||
        command.some((arg, i) => arg !== recent.command[i])
      ) {
        recent = { command };
      }
      return readUsageBudget(command, readSummary, recent);
    },
  });
  return (settings: ServerSettings, readSummary: ReadSummary) =>
    Cache.get(inFlight, { settings, readSummary });
});
