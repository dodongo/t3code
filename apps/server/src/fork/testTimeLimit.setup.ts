import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { forkTestTimeLimit, loadScaledLimit } from "./testTimeLimit.ts";

const configuredLimit = process.env.FORK_TEST_LIMIT_MS;
if (configuredLimit !== undefined) {
  const configured = Number(configuredLimit);
  if (!Number.isSafeInteger(configured) || configured <= 0) {
    throw new Error("FORK_TEST_LIMIT_MS must be a positive integer");
  }
  const limit = loadScaledLimit(
    configured,
    NodeOS.loadavg()[0] ?? 0,
    NodeOS.availableParallelism(),
  );
  vi.setConfig({ testTimeout: limit, hookTimeout: limit });
  const starts = new WeakMap<object, number>();
  beforeEach(({ task }) => {
    starts.set(task, NodePerfHooks.performance.now());
  });
  afterEach(({ task }) => {
    const start = starts.get(task);
    if (start === undefined) return;
    forkTestTimeLimit(task.name, NodePerfHooks.performance.now() - start, limit);
  });
}
