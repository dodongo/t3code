import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as ServerSettings from "../../serverSettings.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { checkAgentWorkspace } from "./check.ts";
import { makeAgentWorkspace } from "./policy.ts";

it.effect("reads the worktree setting for each request", () =>
  Effect.gen(function* () {
    const { getSettings } = yield* ServerSettings.ServerSettingsService;
    const settings = yield* getSettings;
    const current = yield* Ref.make(settings);
    const choose = makeAgentWorkspace(Ref.get(current));
    expect(yield* choose({ request: "explicit" })).toBe("worktree");
    yield* Ref.set(current, {
      ...settings,
      delegation: { ...settings.delegation, agentWorktrees: false },
    });
    expect(yield* choose({ request: "default" })).toBe("root");
    expect((yield* Effect.flip(choose({ request: "explicit" }))).message).toContain("git-repo");
    expect(
      (yield* Effect.flip(choose({ request: "explicit", profile: "reviewer" }))).message,
    ).toContain("profile 'reviewer'");
    yield* Ref.set(current, {
      ...settings,
      delegation: { ...settings.delegation, agentWorktrees: true },
    });
    expect(yield* choose({ request: "default" })).toBe("worktree");
    expect(yield* choose({ request: "explicit" })).toBe("worktree");
  }).pipe(Effect.provide(ServerSettings.layerTest())),
);

it.effect("keeps the worktree with noop hooks", () =>
  Effect.gen(function* () {
    expect(yield* checkAgentWorkspace({ request: "explicit" })).toBe("worktree");
    expect(yield* checkAgentWorkspace({ request: "default" })).toBe("worktree");
  }).pipe(Effect.provide(ForkHooks.noop)),
);
