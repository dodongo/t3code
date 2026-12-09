import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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
const isCooldownRefusal = Schema.is(ForkRefusal);

export const makeProfileCooldownHooks = Effect.gen(function* () {
  const store = yield* ForkReadModel;
  const check = Effect.fn("ProfileCooldown.check")(function* (
    profile: string | undefined,
    parentThreadId: unknown,
  ) {
    if (profile === undefined || parentThreadId === null) return;
    let failures = 0;
    let latest:
      | { readonly completedAt: DateTime.Utc; readonly failure: OrchestrationV2ProviderFailure }
      | undefined;
    for (const outcome of yield* store.recentProfileOutcomes(profile, OUTCOMES_READ)) {
      if (outcome.status === "completed") break;
      if (outcome.failure === undefined || !PROVIDER_FAILURES.has(outcome.failure.class)) continue;
      failures += 1;
      latest ??= { completedAt: outcome.completedAt, failure: outcome.failure };
    }
    if (latest === undefined) return;
    const { resetAt } = latest.failure;
    const until =
      latest.failure.class === "usage_limit" && typeof resetAt === "string"
        ? DateTime.makeUnsafe(resetAt)
        : DateTime.add(latest.completedAt, {
            milliseconds: Math.min(COOLDOWN_BASE_MS * 2 ** (failures - 1), COOLDOWN_MAX_MS),
          });
    if (!DateTime.isLessThan(yield* DateTime.now, until)) return;
    const runs = failures === 1 ? "run" : `${failures} runs`;
    return yield* new ForkRefusal({
      message: `PROFILE UNAVAILABLE: ${profile}'s last ${runs} failed with provider errors, the newest at ${DateTime.formatIso(latest.completedAt)}: ${latest.failure.message} T3 lets its next run start at ${DateTime.formatIso(until)}. Continue without this profile and report it as unavailable.`,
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
