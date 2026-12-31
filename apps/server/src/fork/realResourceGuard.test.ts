// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Uses the real Node APIs the guard watches.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimers from "node:timers";
import * as NodeTimersPromises from "node:timers/promises";
import { expect, it } from "vite-plus/test";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  assertSimulated,
  realWaitLimitMs,
  trackTests,
  watchRealResources,
} from "./realResourceGuard.ts";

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

const recordUse = async (body: () => Promise<unknown>) => {
  const watcher = watchRealResources();
  const previous = watcher.current();
  const use = watcher.start();
  try {
    await body();
    return use;
  } finally {
    watcher.resume(previous);
  }
};

// oxlint-disable t3code/no-real-time-wait-in-tests -- the guard under test measures real timers
it.each([
  ["node:timers setTimeout", () => new Promise((done) => NodeTimers.setTimeout(done, 5))],
  ["node:timers/promises setTimeout", () => NodeTimersPromises.setTimeout(5)],
  ["node:timers/promises scheduler.wait", () => NodeTimersPromises.scheduler.wait(5)],
  [
    "node:timers/promises setInterval",
    async () => {
      for await (const _ of NodeTimersPromises.setInterval(5)) break;
    },
  ],
  [
    "global setInterval",
    () =>
      new Promise<void>((done) => {
        const timer = setInterval(() => {
          clearInterval(timer);
          done();
        }, 5);
      }),
  ],
])("counts %s", { tags: ["real"] }, async (_, wait) => {
  expect((await recordUse(wait)).waitedMs).toBe(5);
});
// oxlint-enable t3code/no-real-time-wait-in-tests

it("records an on-disk database opened in a worker thread", { tags: ["real"] }, async () => {
  using directory = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "guard-"));
  const filename = NodePath.join(directory.path, "test.db");
  const use = await recordUse(() =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE entries(name TEXT)`;
    }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename, writerWorker: true, readerWorker: true })),
      Effect.runPromise,
    ),
  );
  expect(use.resources).toContain("a worker thread");
});

it("rejects a concurrent test, whose resources another test's record could hide", () => {
  const watcher = watchRealResources();
  const previous = watcher.current();
  try {
    const tests = trackTests(watcher);
    tests.startTest({ name: "serial" });
    expect(() => tests.startTest({ name: "overlapping", concurrent: true })).toThrow(
      "overlapping runs concurrently",
    );
  } finally {
    watcher.resume(previous);
  }
});

it("fails the file when a timer from an ended test fires during a later one", () => {
  const watcher = watchRealResources();
  const previous = watcher.current();
  try {
    const tests = trackTests(watcher);
    tests.startTest({ name: "schedules" });
    const scheduled = watcher.current();
    tests.endTest("schedules");
    tests.startTest({ name: "waits" });
    scheduled.waitedMs += realWaitLimitMs;
    tests.endTest("waits");
    expect(() => tests.endFile()).toThrow(`schedules used ${realWaitLimitMs} ms of real timers`);
  } finally {
    watcher.resume(previous);
  }
});
