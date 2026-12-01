import * as Effect from "effect/Effect";
import type { ForkHooks } from "../ForkHooks.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";

export const makeRuntimeInstructions =
  (
    getSettings: ServerSettingsService["Service"]["getSettings"],
  ): ForkHooks["Service"]["runtimeInstructions"] =>
  ({ delegationProfile, isListedMainThread }) =>
    delegationProfile === undefined && !isListedMainThread
      ? Effect.undefined
      : getSettings.pipe(
          Effect.map(({ delegation }) =>
            delegationProfile === undefined
              ? delegation.instructions
              : delegation.profiles[delegationProfile]?.instructions,
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not load delegation instructions.", error).pipe(
              Effect.as(undefined),
            ),
          ),
        );
