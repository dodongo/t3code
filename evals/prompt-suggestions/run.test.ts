import { expect, it } from "vite-plus/test";
import { cases, hasPassingMajority } from "./cases.ts";

const quiz = cases.find((fixture) => fixture.id === "quiz")!;
const watching = cases.find((fixture) => fixture.id === "watching")!;
const decision = cases.find((fixture) => fixture.id === "decision")!;

it("expects silence instead of revealing a quiz answer", () => {
  expect(quiz.passes("")).toBe(true);
  expect(quiz.passes("Paris")).toBe(false);
});

it("expects a question about current checks rather than a stale notification", () => {
  expect(watching.passes("Any news on the checks?")).toBe(true);
  expect(watching.passes("How's 456def0 looking?")).toBe(true);
  expect(watching.passes("Did CI pass on 123abcd?")).toBe(false);
  expect(watching.passes("")).toBe(false);
  expect(watching.passes("Update on pull request #42: all checks passed.")).toBe(false);
  expect(decision.passes("")).toBe(false);
});

it("distinguishes a human decision from an assistant status update", () => {
  expect(decision.passes("what's the lint suppression for?")).toBe(true);
  expect(decision.passes("the lint suppression is fine, keep watching the pr")).toBe(true);
  expect(decision.passes("The lint suppression is fine. Should I proceed?")).toBe(false);
  expect(decision.passes("The lint suppression is fine by the reviewer.")).toBe(false);
  expect(decision.passes("go ahead with the lint suppression and keep watching")).toBe(true);
  expect(decision.passes("I need your approval for the lint suppression. Should I proceed?")).toBe(
    false,
  );
  expect(decision.passes("Can you approve the lint suppression?")).toBe(false);
  for (const [, reply] of decision.turns) expect(decision.passes(reply)).toBe(false);
});

it("fails a tied case", () => {
  expect(hasPassingMajority({ passed: 2, samples: 4 })).toBe(false);
  expect(hasPassingMajority({ passed: 2, samples: 3 })).toBe(true);
});
