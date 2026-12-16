import { assert, it } from "@effect/vitest";
import { claudeContextLimits } from "./contextLimits.ts";

it("reports the effective stack window rather than Claude's padded trigger setting", () => {
  const usage = { maxTokens: 148_713, isAutoCompactEnabled: true, autoCompactThreshold: 115_713 };
  assert.deepEqual(claudeContextLimits(usage, true), {
    maxTokens: 128_000,
    autoCompactThreshold: 115_713,
  });
  assert.equal(claudeContextLimits(usage, false).maxTokens, 148_713);
  assert.equal(claudeContextLimits({ ...usage, maxTokens: 120_000 }, true).maxTokens, 120_000);
  assert.deepEqual(claudeContextLimits({ ...usage, isAutoCompactEnabled: false }, true), {
    maxTokens: 148_713,
  });
});
