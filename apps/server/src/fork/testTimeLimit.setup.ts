import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";
import { afterAll, afterEach, beforeEach, vi } from "vite-plus/test";
import { trackTests, watchRealResources } from "./realResourceGuard.ts";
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
  const tests = trackTests(watchRealResources());
  const starts = new WeakMap<object, number>();
  beforeEach(({ task }) => {
    tests.startTest(task);
    starts.set(task, NodePerfHooks.performance.now());
  });
  afterEach(({ task }) => {
    const start = starts.get(task);
    if (start === undefined) return;
    tests.endTest(task.name);
    forkTestTimeLimit(task.name, NodePerfHooks.performance.now() - start, limit);
  });
  afterAll(() => tests.endFile());
}
