// @effect-diagnostics nodeBuiltinImport:off - starts plain Node the way the dev server and evals do.
import * as NodeChildProcess from "node:child_process";

import { expect, it } from "@effect/vitest";

it("starts the source CLI in plain Node with the device package installed under node_modules", () => {
  const result = NodeChildProcess.spawnSync(process.execPath, ["src/bin.ts", "--help"], {
    cwd: `${import.meta.dirname}/../..`,
    encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("USAGE");
});
