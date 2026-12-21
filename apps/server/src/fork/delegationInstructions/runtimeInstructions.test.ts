import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ServerSettingsError, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { makeRuntimeInstructions } from "./runtimeInstructions.ts";

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  delegation: {
    providerByVendor: {},
    instructions: "Keep the main thread focused.",
    profiles: {
      reviewer: {
        model: "openai:gpt-5.5",
        checkout: "shared",
        deniedSkills: [],
        instructions: "Review carefully.",
      },
    },
  },
} as const;

const threadId = ThreadId.make("thread");
const main = { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId };
const child = { ...main, parentThreadId: threadId, relationshipToParent: "subagent" } as const;

it.effect.each(
  (
    [
      ["profile child", { delegationProfile: "reviewer", lineage: child }, "Review carefully."],
      ["listed main", { lineage: main }, "Keep the main thread focused."],
      ["linked task", { lineage: main, linkedTask: true }, undefined],
      [
        "profiled linked task",
        { lineage: main, linkedTask: true, delegationProfile: "reviewer" },
        "Review carefully.",
      ],
      [
        "side chat",
        { delegationProfile: "reviewer", lineage: { ...child, sideChat: true } },
        undefined,
      ],
      [
        "workflow step",
        { delegationProfile: "reviewer", lineage: { ...main, workflowStep: true } },
        undefined,
      ],
      ["unprofiled subagent", { lineage: child }, undefined],
      ["missing profile", { delegationProfile: "missing", lineage: child }, undefined],
    ] as const
  ).map(([name, input, expected]) => ({ name, input, expected })),
)("runtimeInstructions: $name", ({ input, expected }) =>
  Effect.gen(function* () {
    const resolve = makeRuntimeInstructions(Effect.succeed(settings));
    expect(yield* resolve({ threadId, ...input })).toEqual(
      expected === undefined ? undefined : { instructions: expected },
    );
  }),
);

it.effect("keeps designation independent of supplemental text", () =>
  Effect.gen(function* () {
    for (const delegation of [
      settings.delegation,
      { ...settings.delegation, mainOrchestratorInstructions: "" },
    ]) {
      const resolve = makeRuntimeInstructions(
        Effect.succeed({ ...settings, delegation }),
        Effect.succeed(threadId),
      );
      expect(yield* resolve({ threadId, lineage: main })).toEqual({
        instructions: settings.delegation.instructions,
        mainOrchestrator: true,
      });
    }
  }),
);

it.effect("runtimeInstructions: settings read failure leaves instructions unset", () =>
  Effect.gen(function* () {
    const resolve = makeRuntimeInstructions(
      Effect.fail(
        new ServerSettingsError({ settingsPath: "settings.json", operation: "read-file" }),
      ),
    );
    expect(yield* resolve({ threadId, lineage: main })).toBeUndefined();
  }),
);
