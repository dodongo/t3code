import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type { ForkHooks } from "../ForkHooks.ts";
import type { ServerSettingsService } from "../../serverSettings.ts";

export const makeRuntimeInstructions =
  (
    getSettings: ServerSettingsService["Service"]["getSettings"],
    mainOrchestrator: Effect.Effect<ThreadId | undefined> = Effect.undefined,
  ): ForkHooks["Service"]["runtimeInstructions"] =>
  ({ threadId, delegationProfile, lineage, linkedTask }) =>
    lineage.sideChat === true ||
    lineage.workflowStep === true ||
    (delegationProfile === undefined && (linkedTask || !isListedThreadLineage(lineage)))
      ? Effect.undefined
      : getSettings.pipe(
          Effect.flatMap(
            Effect.fnUntraced(function* ({ delegation }) {
              if (
                delegationProfile === undefined &&
                lineage.parentThreadId === null &&
                (yield* mainOrchestrator) === threadId
              ) {
                const { mainOrchestratorInstructions } = delegation;
                return {
                  ...(mainOrchestratorInstructions
                    ? { instructions: mainOrchestratorInstructions }
                    : {}),
                  mainOrchestrator: true as const,
                };
              }
              const instructions =
                delegationProfile === undefined
                  ? delegation.instructions
                  : delegation.profiles[delegationProfile]?.instructions;
              return instructions === undefined ? undefined : { instructions };
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not load delegation instructions.", error).pipe(
              Effect.as(undefined),
            ),
          ),
        );
