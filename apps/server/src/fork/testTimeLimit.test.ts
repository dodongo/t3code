import { describe, expect, it } from "vite-plus/test";

import { forkTestTimeLimit, loadScaledLimit } from "./testTimeLimit.ts";

describe("loadScaledLimit", () => {
  it("keeps the limit while the load fits the CPUs", () => {
    expect(loadScaledLimit(2_000, 9, 18)).toBe(2_000);
    expect(loadScaledLimit(2_000, 18, 18)).toBe(2_000);
  });

  it("stretches the limit by the load per CPU", () => {
    expect(loadScaledLimit(2_000, 27, 18)).toBe(3_000);
  });
});

describe("forkTestTimeLimit", () => {
  it("fails only a fork test that runs past its limit", () => {
    const fork = "/repo/apps/server/src/fork/example.test.ts";
    expect(() => forkTestTimeLimit(fork, "slow", 2_001, 2_000)).toThrow(
      "slow took 2001.0 ms (fork test limit: 2000 ms)",
    );
    expect(() => forkTestTimeLimit(fork, "fast", 2_000, 2_000)).not.toThrow();
    expect(() =>
      forkTestTimeLimit("/repo/apps/server/src/mcp/example.test.ts", "slow", 9_000, 2_000),
    ).not.toThrow();
  });
});
