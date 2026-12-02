import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import { describe, expect, it } from "@effect/vitest";
import { withDelegationWorkspace } from "./withDelegationWorkspace.ts";

describe("withDelegationWorkspace", () => {
  it.effect.each(["failure", "replay", "committed"] as const)(
    "dispatch %s controls whether the workspace is rolled back",
    (scenario) =>
      Effect.gen(function* () {
        const releases = yield* Ref.make(0);
        const result = yield* withDelegationWorkspace(
          Effect.succeed({ cwd: "/child", rollback: Ref.update(releases, (count) => count + 1) }),
          (workspace) => {
            expect(workspace?.cwd).toBe("/child");
            return scenario === "failure"
              ? Effect.fail("dispatch failed")
              : Effect.succeed({ replayed: scenario === "replay" });
          },
        ).pipe(Effect.result);
        expect(result).toEqual(
          scenario === "failure"
            ? Result.fail("dispatch failed")
            : Result.succeed({ replayed: scenario === "replay" }),
        );
        expect(yield* Ref.get(releases)).toBe(scenario === "committed" ? 0 : 1);
      }),
  );
});
