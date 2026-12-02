import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import { describe, expect, it } from "@effect/vitest";
import { ForkHooks } from "./ForkHooks.ts";
import { prepareDelegationWorkspace } from "./withDelegationWorkspace.ts";

describe("prepareDelegationWorkspace", () => {
  it.effect.each(["failure", "replay", "reuse", "committed"] as const)(
    "releases only an uncommitted workspace after %s",
    (scenario) =>
      Effect.gen(function* () {
        const releases = yield* Ref.make(0);
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const prepared = yield* prepareDelegationWorkspace(
              Option.some({
                beforeAgentRun: ForkHooks.allowAgentRun,
                beforeQueuedDelivery: () => Effect.void,
                runtimeInstructions: () => Effect.undefined,
                prepareDelegationWorkspace: () =>
                  Effect.succeed({
                    cwd: "/child",
                    rollback: Ref.update(releases, (count) => count + 1),
                  }),
              }),
              { profile: undefined, cwd: "/parent", parentThreadId: ThreadId.make("parent") },
            );
            expect(prepared?.cwd).toBe("/child");
            if (scenario === "failure") return yield* Effect.fail("dispatch failed");
            if (scenario !== "reuse")
              yield* prepared?.recordDispatch({ replayed: scenario === "replay" }) ?? Effect.void;
            yield* prepared?.release ?? Effect.void;
            expect(yield* Ref.get(releases)).toBe(scenario === "committed" ? 0 : 1);
          }),
        ).pipe(Effect.result);
        expect(result).toEqual(
          scenario === "failure" ? Result.fail("dispatch failed") : Result.succeed(undefined),
        );
        expect(yield* Ref.get(releases)).toBe(scenario === "committed" ? 0 : 1);
      }),
  );
});
