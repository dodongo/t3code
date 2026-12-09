import type { OrchestrationV2ProviderFailureClass } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type ForkHooks, ForkRefusal } from "../ForkHooks.ts";
import { type ProfileRunOutcome, ForkReadModel } from "../ReadModel.ts";

const COOLDOWN_BASE_MS = 60_000;
const COOLDOWN_MAX_MS = 30 * 60_000;
const OUTCOMES_READ = 6;
const PROVIDER_FAILURES: ReadonlySet<OrchestrationV2ProviderFailureClass> = new Set([
  "usage_limit",
  "provider_error",
  "transport_error",
  "permission_error",
]);
const isCooldownRefusal = Schema.is(ForkRefusal);

/**
 * When a profile's newest delegated runs failed with provider errors, the time its next run may
 * start: the provider's usage reset, or a backoff that doubles with each failure in a row.
 * A completed run ends the streak, so the first run after the cooldown confirms the profile works.
 */
export function profileCooldown(outcomes: ReadonlyArray<ProfileRunOutcome>) {
  let failures = 0;
  let latest: (ProfileRunOutcome & { readonly failure: { readonly message: string } }) | undefined;
  for (const outcome of outcomes) {
    if (outcome.status === "completed") break;
    if (outcome.failure === undefined || !PROVIDER_FAILURES.has(outcome.failure.class)) continue;
    failures += 1;
    latest ??= { ...outcome, failure: outcome.failure };
  }
  if (latest === undefined) return undefined;
  const resetAt =
    latest.failure.class === "usage_limit" && typeof latest.failure.resetAt === "string"
      ? DateTime.makeUnsafe(latest.failure.resetAt)
      : undefined;
  const until =
    resetAt ??
    DateTime.add(latest.completedAt, {
      milliseconds: Math.min(COOLDOWN_BASE_MS * 2 ** (failures - 1), COOLDOWN_MAX_MS),
    });
  return { failures, latest, until };
}

export const makeProfileCooldownHooks = Effect.gen(function* () {
  const store = yield* ForkReadModel;
  const check = Effect.fn("ProfileCooldown.check")(function* (
    profile: string | undefined,
    parentThreadId: unknown,
  ) {
    if (profile === undefined || parentThreadId === null) return;
    const cooldown = profileCooldown(yield* store.recentProfileOutcomes(profile, OUTCOMES_READ));
    if (cooldown === undefined || !DateTime.isLessThan(yield* DateTime.now, cooldown.until)) return;
    const runs = cooldown.failures === 1 ? "run" : `${cooldown.failures} runs`;
    return yield* new ForkRefusal({
      message: `PROFILE UNAVAILABLE: ${profile}'s last ${runs} failed with provider errors, the newest at ${DateTime.formatIso(cooldown.latest.completedAt)}: ${cooldown.latest.failure.message} T3 lets its next run start at ${DateTime.formatIso(cooldown.until)}. Continue without this profile and report it as unavailable.`,
    });
  });
  return {
    beforeAgentRun: ({ profile, parentThreadId }) =>
      check(profile, parentThreadId).pipe(
        Effect.mapError((error) =>
          isCooldownRefusal(error)
            ? error
            : new ForkRefusal({
                message: `Unable to check the profile's recent runs: ${error.message}`,
              }),
        ),
      ),
  } satisfies Pick<ForkHooks["Service"], "beforeAgentRun">;
});
