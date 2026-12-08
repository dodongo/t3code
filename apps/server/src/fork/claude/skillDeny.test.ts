import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { verifyClaudeSkillDenials } from "./skillDeny.ts";

it.effect("verifyClaudeSkillDenials: does not query commands without denials", () =>
  verifyClaudeSkillDenials(
    [],
    () => Promise.reject(new Error("unexpected query")),
    "1 second",
    String,
  ),
);

it.effect("verifyClaudeSkillDenials: rejects denied command names and aliases", () =>
  Effect.gen(function* () {
    for (const command of [{ name: "restricted" }, { name: "visible", aliases: ["restricted"] }]) {
      const error = yield* Effect.flip(
        verifyClaudeSkillDenials(
          ["restricted"],
          () => Promise.resolve([command]),
          "1 second",
          String,
        ),
      );
      assert.equal(error, `Error: Claude still advertises a denied skill as /${command.name}.`);
    }
  }),
);

it.effect(
  "verifyClaudeSkillDenials: permits unrelated commands and propagates query failures",
  () =>
    Effect.gen(function* () {
      yield* verifyClaudeSkillDenials(
        ["restricted"],
        () => Promise.resolve([{ name: "visible" }]),
        "1 second",
        String,
      );
      const error = yield* Effect.flip(
        verifyClaudeSkillDenials(
          ["restricted"],
          () => Promise.reject(new Error("query failed")),
          "1 second",
          String,
        ),
      );
      assert.equal(error, "Error: query failed");
    }),
);
