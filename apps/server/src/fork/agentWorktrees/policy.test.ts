import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ForkHooks } from "../ForkHooks.ts";
import { checkAgentWorkspace } from "./check.ts";
import { agentWorkspace } from "./policy.ts";

it.effect("uses only the root and rejects explicit worktrees", () =>
  Effect.gen(function* () {
    expect(yield* agentWorkspace({ request: "default" })).toBe("root");
    expect((yield* Effect.flip(agentWorkspace({ request: "explicit" }))).message).toContain(
      "git-repo",
    );
    expect(
      (yield* Effect.flip(agentWorkspace({ request: "explicit", profile: "reviewer" }))).message,
    ).toContain("profile 'reviewer'");
  }),
);

it.effect("keeps the worktree with noop hooks", () =>
  Effect.gen(function* () {
    expect(yield* checkAgentWorkspace({ request: "explicit" })).toBe("worktree");
    expect(yield* checkAgentWorkspace({ request: "default" })).toBe("worktree");
  }).pipe(Effect.provide(ForkHooks.noop)),
);
