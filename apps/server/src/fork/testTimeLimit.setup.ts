import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";
import { afterEach, beforeEach, expect, vi } from "vite-plus/test";
import { forkTestTimeLimit, isForkTest, loadScaledLimit } from "./testTimeLimit.ts";

const configuredLimit = process.env.CHECK_CHANGED_FORK_TEST_LIMIT_MS;
if (configuredLimit !== undefined) {
  const configured = Number(configuredLimit);
  if (!Number.isSafeInteger(configured) || configured <= 0) {
    throw new Error("CHECK_CHANGED_FORK_TEST_LIMIT_MS must be a positive integer");
  }
  const limit = loadScaledLimit(
    configured,
    NodeOS.loadavg()[0] ?? 0,
    NodeOS.availableParallelism(),
  );
  const file = expect.getState().testPath;
  if (file !== undefined && isForkTest(file)) {
    vi.setConfig({ testTimeout: limit, hookTimeout: limit });
  }
  const starts = new WeakMap<object, number>();
  beforeEach(({ task }) => {
    starts.set(task, NodePerfHooks.performance.now());
  });
  afterEach(({ task }) => {
    const start = starts.get(task);
    if (start === undefined) return;
    forkTestTimeLimit(
      task.file.filepath,
      task.name,
      NodePerfHooks.performance.now() - start,
      limit,
    );
  });
}
