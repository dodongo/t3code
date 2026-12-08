import { describe, expect, it } from "vite-plus/test";

import { forkTestTimeLimit, loadScaledLimit } from "./testTimeLimit.ts";

describe("loadScaledLimit", () => {
  it("keeps the limit while the load fits the CPUs", () => {
    expect(loadScaledLimit(1_000, 9, 18)).toBe(1_000);
    expect(loadScaledLimit(1_000, 18, 18)).toBe(1_000);
  });

  it("stretches the limit by the load per CPU", () => {
    expect(loadScaledLimit(1_000, 27, 18)).toBe(1_500);
  });
});

describe("forkTestTimeLimit", () => {
  it("fails a test that runs past its limit", () => {
    expect(() => forkTestTimeLimit("slow", 1_001, 1_000)).toThrow(
      "slow took 1001.0 ms (fork test limit: 1000 ms)",
    );
    expect(() => forkTestTimeLimit("fast", 1_000, 1_000)).not.toThrow();
  });
});
