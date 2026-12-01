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

it.effect.each(
  (
    [
      [
        "profile child",
        { delegationProfile: "reviewer", isListedMainThread: false },
        "Review carefully.",
      ],
      ["listed main", { isListedMainThread: true }, "Keep the main thread focused."],
      ["side chat", { isListedMainThread: false }, undefined],
      ["workflow step", { isListedMainThread: false }, undefined],
      ["unprofiled subagent", { isListedMainThread: false }, undefined],
      ["missing profile", { delegationProfile: "missing", isListedMainThread: false }, undefined],
    ] as const
  ).map(([name, input, expected]) => ({ name, input, expected })),
)("runtimeInstructions: $name", ({ input, expected }) =>
  Effect.gen(function* () {
    const resolve = makeRuntimeInstructions(Effect.succeed(settings));
    expect(yield* resolve({ threadId, ...input })).toBe(expected);
  }),
);

it.effect("runtimeInstructions: settings read failure leaves instructions unset", () =>
  Effect.gen(function* () {
    const resolve = makeRuntimeInstructions(
      Effect.fail(
        new ServerSettingsError({ settingsPath: "settings.json", operation: "read-file" }),
      ),
    );
    expect(yield* resolve({ threadId, isListedMainThread: true })).toBeUndefined();
  }),
);
