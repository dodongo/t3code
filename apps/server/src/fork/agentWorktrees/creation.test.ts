import { GitCommandError, type ServerSettingsError } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerSettings from "../../serverSettings.ts";
import type { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import {
  guardWorktreeCreation,
  layer,
  WorktreeCreationRefusal,
  worktreeImportAllowed,
} from "./creation.ts";

const created = { worktree: { path: "/repo.worktrees/1", branch: "t3/x" } } as never;
const input = { cwd: "/repo", refName: "main", newRefName: "t3/x", path: null };

const createWith = (refusal: Layer.Layer<never, ServerSettingsError>) =>
  Effect.gen(function* () {
    const calls: unknown[] = [];
    const driver = yield* guardWorktreeCreation<Pick<GitVcsDriver["Service"], "createWorktree">>({
      createWorktree: (request) => Effect.sync(() => calls.push(request)).pipe(Effect.as(created)),
    });
    const result = yield* driver.createWorktree(input).pipe(Effect.result);
    const imported = yield* (yield* worktreeImportAllowed).pipe(Effect.result);
    return { calls, result, imported };
  }).pipe(Effect.provide(refusal));

it.effect.each([
  { name: "unset", overrides: {}, refused: false },
  { name: "on", overrides: { delegation: { agentWorktrees: true } }, refused: false },
  { name: "off", overrides: { delegation: { agentWorktrees: false } }, refused: true },
])("creates worktrees only while agentWorktrees is not off ($name)", ({ overrides, refused }) =>
  Effect.gen(function* () {
    const { calls, result, imported } = yield* createWith(
      layer.pipe(Layer.provide(ServerSettings.layerTest(overrides))),
    );
    expect(calls).toEqual(refused ? [] : [input]);
    if (!refused) {
      expect(result).toMatchObject({ _tag: "Success", success: created });
      expect(imported._tag).toBe("Success");
      return;
    }
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "GitCommandError", operation: "GitVcsDriver.createWorktree", cwd: "/repo" },
    });
    expect(result._tag === "Failure" && result.failure.detail).toContain("git-repo");
    expect(imported).toMatchObject({
      _tag: "Failure",
      failure: { code: "invalid_request", message: expect.stringContaining("git-repo") },
    });
  }),
);

it.effect("refuses worktrees when the setting cannot be read", () =>
  Effect.gen(function* () {
    const { calls, result } = yield* createWith(
      layer.pipe(
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.fail(
              new GitCommandError({ operation: "x", command: "x", cwd: "/", detail: "x" }),
            ) as never,
          }),
        ),
      ),
    );
    expect(calls).toEqual([]);
    expect(result._tag === "Failure" && result.failure.detail).toBe(
      "Unable to read the agent worktree setting.",
    );
  }),
);

it.effect("creates worktrees when nothing provides a refusal", () =>
  Effect.gen(function* () {
    const { calls, imported } = yield* createWith(Layer.empty);
    expect(calls).toEqual([input]);
    expect(imported._tag).toBe("Success");
    expect(yield* yield* WorktreeCreationRefusal).toBeUndefined();
  }),
);
