import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
} from "@t3tools/contracts/orchestrationV2";
import { usageReports } from "@t3tools/provider-core/server/usageLimits";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as Cache from "effect/Cache";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { type ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { ForkReadModel } from "../ReadModel.ts";

const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_MAX_MS = 30 * 60_000;
const OUTCOMES_READ = 6;
const PROVIDER_FAILURES: ReadonlySet<OrchestrationV2ProviderFailureClass> = new Set([
  "usage_limit",
  "provider_error",
  "transport_error",
  "permission_error",
]);
const CHECKED_KINDS: ReadonlySet<string> = new Set([
  "send",
  "attachmentSend",
  "queuePromote",
  "scheduledRunNow",
]);

/**
 * A profile whose newest runs on a provider instance failed with provider errors waits one
 * minute, doubled per failure in a row up to 30, or until a usage limit resets. A newer full
 * Claude probe with room for this model can shorten the reset wait to the backoff. One
 * run checks the instance: other runs wait while it is active, and its completion ends the streak.
 */
export const makeProfileCooldownHooks = Effect.gen(function* () {
  const store = yield* ForkReadModel;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const probes = yield* Cache.make({
    capacity: 1,
    timeToLive: "10 seconds",
    lookup: ([program, ...args]: readonly [string, ...string[]]) =>
      spawner
        .exitCode(
          ChildProcess.make(program, args, {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        )
        .pipe(
          Effect.timeout("7 seconds"),
          Effect.match({
            onFailure: (error) =>
              error._tag === "TimeoutError"
                ? "Provider preflight timed out."
                : "Provider preflight could not run.",
            onSuccess: (code) =>
              code === 0 ? undefined : `Provider preflight failed (exit ${code}).`,
          }),
        ),
  });
  const reservations = new Set<string>();
  const profileUnavailable: NonNullable<ForkHooks["Service"]["profileUnavailable"]> = Effect.fn(
    "ProfileCooldown.profileUnavailable",
  )(function* ({ profile, providerInstanceId, model, provider, retryScope, preflight }) {
    if (
      preflight?.targets.some(
        (target) =>
          target.providerInstanceId === providerInstanceId &&
          model.startsWith(target.modelPrefix ?? ""),
      )
    ) {
      const reason = yield* Cache.get(probes, preflight.command);
      if (reason !== undefined) return reason;
    }
    const key = `${profile.length}:${profile}${providerInstanceId.length}:${providerInstanceId}${model}`;
    const reserved = reservations.has(key);
    const now = yield* DateTime.now;
    const { ended, latestActiveAt } = yield* store
      .recentProfileOutcomes({
        profile,
        providerInstanceId,
        model,
        limit: OUTCOMES_READ,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new ForkRefusal({
              message: `Unable to check the profile's recent runs: ${error.message}`,
            }),
        ),
      );
    let failures = 0;
    let latest:
      | { readonly at: DateTime.Utc; readonly failure: OrchestrationV2ProviderFailure }
      | undefined;
    for (const outcome of ended) {
      if (outcome.status === "completed") break;
      if (outcome.failure === undefined || !PROVIDER_FAILURES.has(outcome.failure.class)) continue;
      failures += 1;
      latest ??= { at: outcome.at, failure: outcome.failure };
    }
    if (latest === undefined) return undefined;
    const { resetAt } = latest.failure;
    const backoff = DateTime.add(latest.at, {
      milliseconds: Math.min(COOLDOWN_BASE_MS * 2 ** (failures - 1), COOLDOWN_MAX_MS),
    });
    const until =
      latest.failure.class === "usage_limit" && typeof resetAt === "string"
        ? DateTime.makeUnsafe(resetAt)
        : backoff;
    const runs = failures === 1 ? "run" : `${failures} runs`;
    const failed = `Its last ${runs} on ${providerInstanceId} failed with provider errors, the newest at ${DateTime.formatIso(latest.at)}: ${latest.failure.message}`;
    const checking = `${failed} A newer run is checking whether it works again.`;
    const active =
      latestActiveAt !== undefined && DateTime.isGreaterThan(latestActiveAt, latest.at);
    if (!DateTime.isLessThan(now, until)) {
      return active &&
        DateTime.isGreaterThanOrEqualTo(
          latestActiveAt,
          DateTime.subtract(now, { milliseconds: COOLDOWN_MAX_MS }),
        )
        ? checking
        : undefined;
    }
    const blocked = `${failed} It can try again at ${DateTime.formatIso(until)}.`;
    if (
      latest.failure.class !== "usage_limit" ||
      DateTime.isLessThan(now, backoff) ||
      provider?.instanceId !== providerInstanceId ||
      provider.driver !== "claudeAgent"
    )
      return blocked;
    if (active || reserved) return checking;
    const probe = usageReports(provider).find((report) => !report.partial)?.usageLimits;
    const nowMs = DateTime.toEpochMillis(now);
    if (
      !probe ||
      !(
        Date.parse(probe.checkedAt) > DateTime.toEpochMillis(latest.at) &&
        Date.parse(probe.checkedAt) <= nowMs
      )
    )
      return blocked;
    if (
      !probe.windows.some(({ id }) => id === "seven_day") ||
      (windowLimitsModel({ id: "seven_day_fable" }, model) &&
        !probe.windows.some(({ id }) => id === "seven_day_fable"))
    )
      return blocked;
    for (const limits of [probe, provider.usageLimits]) {
      if (
        !limits ||
        limits.unavailable ||
        limits.needsUsageAccess ||
        limits.windows.some(
          (window) =>
            window.id !== "monthly_spend" &&
            windowLimitsModel(window, model) &&
            window.usedPercent >= 100,
        )
      )
        return blocked;
    }
    if (reservations.has(key)) return checking;
    if (retryScope) {
      reservations.add(key);
      yield* Effect.uninterruptible(
        Scope.addFinalizer(
          retryScope,
          Effect.sync(() => reservations.delete(key)),
        ),
      );
    }
    return undefined;
  });
  return {
    profileUnavailable,
    beforeAgentRun: Effect.fn("ProfileCooldown.beforeAgentRun")(function* ({
      kind,
      targetThreadId,
      profile,
      parentThreadId,
    }) {
      if (profile === undefined || parentThreadId === null || !CHECKED_KINDS.has(kind)) return;
      const { providerInstanceId, model } = yield* store
        .thread(targetThreadId)
        .pipe(
          Effect.mapError(
            (error) =>
              new ForkRefusal({ message: `Unable to read the target thread: ${error.message}` }),
          ),
        );
      const reason = yield* profileUnavailable({ profile, providerInstanceId, model });
      if (reason === undefined) return;
      return yield* new ForkRefusal({
        message: `PROFILE UNAVAILABLE: ${profile} cannot take this message on its own model. ${reason} Start a new delegate_task for this work instead, which T3 runs on the next available model.`,
      });
    }),
  } satisfies Pick<ForkHooks["Service"], "beforeAgentRun" | "profileUnavailable">;
});
