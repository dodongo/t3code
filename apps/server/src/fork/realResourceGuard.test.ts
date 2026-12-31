// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Uses the real Node APIs the guard watches.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "vite-plus/test";

import { assertSimulated, realWaitLimitMs, watchRealResources } from "./realResourceGuard.ts";

it("rejects real resources and long waits, and accepts short waits", () => {
  expect(() =>
    assertSimulated("test", { resources: new Set(["process git status"]), waitedMs: 0 }),
  ).toThrow("test used process git status.");
  expect(() =>
    assertSimulated("test", { resources: new Set(), waitedMs: realWaitLimitMs }),
  ).toThrow(`${realWaitLimitMs} ms of real timers`);
  assertSimulated("test", { resources: new Set(), waitedMs: realWaitLimitMs - 1 });
});

it(
  "records processes, ports, on-disk databases and elapsed timers",
  { tags: ["real"] },
  async () => {
    const watcher = watchRealResources();
    const previous = watcher.current();
    using directory = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "guard-"));
    const use = watcher.start();
    try {
      using memory = new NodeSqlite.DatabaseSync(":memory:");
      memory.exec("SELECT 1");
      expect(use).toEqual({ resources: new Set(), waitedMs: 0 });

      using database = new NodeSqlite.DatabaseSync(NodePath.join(directory.path, "test.db"));
      database.exec("SELECT 1");
      NodeChildProcess.spawnSync("/usr/bin/true", ["sync"]);
      await new Promise((resolve) =>
        NodeChildProcess.spawn("/usr/bin/true", ["async"]).on("close", resolve),
      );
      const server = NodeNet.createServer();
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      await new Promise((resolve) => server.close(resolve));
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- the guard under test measures real timers
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(use.resources).toEqual(
        new Set([
          "an on-disk database",
          "process true sync",
          "process true async",
          "a listening port",
        ]),
      );
      expect(use.waitedMs).toBe(5);
    } finally {
      watcher.resume(previous);
    }
  },
);
