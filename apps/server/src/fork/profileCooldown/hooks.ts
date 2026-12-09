import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderFailureClass,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
 * minute, doubled per failure in a row up to 30, or until a usage limit resets. After that one
 * run checks the instance: other runs wait while it is active, and its completion ends the streak.
 */
export const makeProfileCooldownHooks = Effect.gen(function* () {
  const store = yield* ForkReadModel;
  const unavailable = Effect.fn("ProfileCooldown.unavailable")(function* (
    profile: string,
    providerInstanceId: ProviderInstanceId,
  ) {
    const now = yield* DateTime.now;
    const outcomes = yield* store.recentProfileOutcomes({
      profile,
      providerInstanceId,
      limit: OUTCOMES_READ,
      activeSince: DateTime.subtract(now, { milliseconds: COOLDOWN_MAX_MS }),
    });
    let failures = 0;
    let checking = false;
    let latest:
      | { readonly at: DateTime.Utc; readonly failure: OrchestrationV2ProviderFailure }
      | undefined;
    for (const outcome of outcomes) {
      if (outcome.status === "completed") break;
      if (outcome.status === "active") {
        checking ||= latest === undefined;
        continue;
      }
      if (outcome.failure === undefined || !PROVIDER_FAILURES.has(outcome.failure.class)) continue;
      failures += 1;
      latest ??= { at: outcome.at, failure: outcome.failure };
    }
    if (latest === undefined) return undefined;
    const { resetAt } = latest.failure;
    const until =
      latest.failure.class === "usage_limit" && typeof resetAt === "string"
        ? DateTime.makeUnsafe(resetAt)
        : DateTime.add(latest.at, {
            milliseconds: Math.min(COOLDOWN_BASE_MS * 2 ** (failures - 1), COOLDOWN_MAX_MS),
          });
    const runs = failures === 1 ? "run" : `${failures} runs`;
    const failed = `Its last ${runs} on ${providerInstanceId} failed with provider errors, the newest at ${DateTime.formatIso(latest.at)}: ${latest.failure.message}`;
    if (DateTime.isLessThan(now, until)) {
      return `${failed} It can try again at ${DateTime.formatIso(until)}.`;
    }
    return checking ? `${failed} A newer run is checking whether it works again.` : undefined;
  });
  const profileUnavailable: NonNullable<ForkHooks["Service"]["profileUnavailable"]> = ({
    profile,
    providerInstanceId,
  }) =>
    unavailable(profile, providerInstanceId).pipe(
      Effect.mapError(
        (error) =>
          new ForkRefusal({
            message: `Unable to check the profile's recent runs: ${error.message}`,
          }),
      ),
    );
  return {
    profileUnavailable,
    beforeAgentRun: Effect.fn("ProfileCooldown.beforeAgentRun")(function* ({
      kind,
      targetThreadId,
      profile,
      parentThreadId,
    }) {
      if (profile === undefined || parentThreadId === null || !CHECKED_KINDS.has(kind)) return;
      const { providerInstanceId } = yield* store
        .thread(targetThreadId)
        .pipe(
          Effect.mapError(
            (error) =>
              new ForkRefusal({ message: `Unable to read the target thread: ${error.message}` }),
          ),
        );
      const reason = yield* profileUnavailable({ profile, providerInstanceId });
      if (reason === undefined) return;
      return yield* new ForkRefusal({
        message: `PROFILE UNAVAILABLE: ${profile} cannot take this message on its own model. ${reason} Start a new delegate_task for this work instead, which T3 runs on the main model.`,
      });
    }),
  } satisfies Pick<ForkHooks["Service"], "beforeAgentRun" | "profileUnavailable">;
});
