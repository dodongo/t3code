// oxlint-disable effecttsgo/node-builtin-import -- loads the package in plain Node the way the dev server and evals do.
import * as NodeChildProcess from "node:child_process";

import { expect, it } from "@effect/vitest";

const script = `
import { createRequire } from "node:module";
const manifest = createRequire(process.cwd() + "/")("@dotfiles/device/package.json");
for (const entry of Object.keys(manifest.exports))
  if (!entry.endsWith(".json")) await import("@dotfiles/device" + entry.slice(1));
`;

it(
  "loads every device package entry in plain Node from under node_modules",
  { tags: ["real"] },
  () => {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: `${import.meta.dirname}/../..`, encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  },
);
