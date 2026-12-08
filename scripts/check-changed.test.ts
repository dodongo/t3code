// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
=======
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
import * as TestClock from "effect/testing/TestClock";

<<<<<<< HEAD
import { runSteps, type Step } from "./check-changed.ts";
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
import {
  comparisonBase,
  defaultConcurrency,
  docReaderTests,
  gitLines,
  ignoredCheckInputs,
  runSteps,
  splitTests,
  type Step,
} from "./check-changed.ts";
=======
import { runSteps, selectForkTests, splitTests, type Step } from "./check-changed.ts";
import { comparisonBase, gitLines, selectPostPushTests } from "./changed-test-selection.ts";
import { forkTestRoots, postPushTestFiles } from "./fork-tests.ts";
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
const GiB = 1024 ** 3;

=======
describe("selectForkTests", () => {
  const allSeams = [
    "apps/server/src/fork/seams/RuntimePolicy.seam.test.ts",
    "apps/server/src/mcp/McpHttpServer.test.ts",
    "apps/server/src/fork/seams/OrchestratorMcpService.seam.test.ts",
    "apps/server/src/mcp/toolkits/core.test.ts",
    "apps/server/src/fork/seams/QueuedDelivery.seam.test.ts",
  ];

  it("maps seam triggers to existing non-integration tests", () => {
    for (const file of selectForkTests(["apps/server/src/fork/live.ts"]).seamTests) {
      expect(NodeFS.statSync(NodePath.join(import.meta.dirname, "..", file)).isFile()).toBe(true);
      expect(file).not.toMatch(/\.integration\.test\./);
    }
  });

  it("runs all removed seam files and fork integration files post-push", () => {
    const root = NodePath.join(import.meta.dirname, "..");
    const files = postPushTestFiles();
    expect(files).toEqual(
      expect.arrayContaining([
        "apps/server/src/mcp/OrchestratorMcpService.test.ts",
        "apps/server/src/orchestration-v2/ClaudeAutomaticDelivery.integration.test.ts",
        "apps/server/src/orchestration-v2/SelectionRestart.integration.test.ts",
        "apps/server/src/orchestration-v2/SteeringCompletion.integration.test.ts",
        "apps/server/src/fork/ReadModel.integration.test.ts",
      ]),
    );
    for (const file of files) {
      expect(NodeFS.statSync(NodePath.join(root, file)).isFile()).toBe(true);
    }
    for (const dir of forkTestRoots) {
      for (const entry of NodeFS.readdirSync(NodePath.join(root, dir), {
        recursive: true,
        encoding: "utf8",
      })) {
        if (/\.integration\.test\.[cm]?[jt]sx?$/.test(entry))
          expect(files).toContain(`${dir}${entry}`);
      }
    }
  });

  it("uses the fork-only tier for changes confined to fork code", () => {
    assert.deepStrictEqual(selectForkTests(["apps/server/src/fork/ForkHooks.ts"]), {
      forkOnly: true,
      runForkTests: true,
      runMobileCompat: true,
      seamTests: allSeams,
    });
  });

  it.each([
    "apps/server/src/orchestration-v2/RuntimePolicy.ts",
    "apps/server/src/orchestration-v2/EffectWorker.ts",
    "apps/server/src/mcp/McpHttpServer.ts",
  ])("selects every seam when %s changes alongside documentation", (file) => {
    assert.deepStrictEqual(selectForkTests([file, "AGENTS.md"]), {
      forkOnly: false,
      runForkTests: true,
      runMobileCompat: true,
      seamTests: allSeams,
    });
  });

  it.each(["pnpm-lock.yaml", "scripts/upstream-watch.json"])(
    "runs fork tests when %s moves a pin they compare against",
    (file) => {
      assert.strictEqual(selectForkTests([file]).runForkTests, true);
    },
  );

  it("selects every seam for live hook composition changes", () => {
    assert.deepEqual(selectForkTests(["apps/server/src/fork/live.ts"]).seamTests, allSeams);
  });

  it.each([
    "packages/contracts/package.json",
    "packages/contracts/src/secretRequest.ts",
    "apps/server/src/ws.ts",
    "apps/server/src/secrets/SecretRequests.ts",
    "packages/provider-core/src/server/ProviderAdapter.ts",
    "apps/web/src/fork/customization.ts",
  ])("runs mobile compatibility for %s", (file) => {
    assert.isTrue(selectForkTests([file, "AGENTS.md"]).runMobileCompat);
  });

  it("skips mobile compatibility for unrelated documentation and web UI changes", () => {
    assert.isFalse(
      selectForkTests(["AGENTS.md", "apps/web/src/components/Button.tsx"]).runMobileCompat,
    );
  });

  it("keeps the fork suite when documentation is changed too", () => {
    assert.deepStrictEqual(selectForkTests(["apps/server/src/fork/ForkHooks.ts", "AGENTS.md"]), {
      forkOnly: false,
      runForkTests: true,
      runMobileCompat: true,
      seamTests: allSeams,
    });
  });
});

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
describe("check:changed", () => {
  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
  it.effect("interrupts a step at its timeout and reports TIMEOUT, apart from FAIL", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
            ),
          },
          { name: "fails", run: Effect.succeed({ ok: false, output: "error" }) },
          { name: "passes", run: Effect.succeed({ ok: true, output: "" }) },
        ],
        { concurrency: 3, timeoutSeconds: 10 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(fiber);

      assert.isTrue(interrupted);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["fails", "FAIL", "0.0s"],
          ["passes", "pass", "0.0s"],
        ],
      );
    }),
  );

  it("runs the .github/scripts node:test files with node --test, not vitest", () => {
    assert.deepStrictEqual(
      splitTests([
        "apps/server/src/ws.test.ts",
        ".github/scripts/ci-changes.test.cjs",
        ".github\\scripts\\thread-transfer-report.test.cjs",
        "scripts/check-changed.test.ts",
      ]),
      {
        vitestTests: ["apps/server/src/ws.test.ts", "scripts/check-changed.test.ts"],
        nodeTests: [
          ".github/scripts/ci-changes.test.cjs",
          ".github\\scripts\\thread-transfer-report.test.cjs",
        ],
      },
    );
  });

  it.effect("fails instead of returning an empty file list when git exits nonzero", () => {
    const spawner = (exitCode: number) =>
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(exitCode === 0 ? "a.ts\nb.ts\n" : "")),
            stderr: Stream.encodeText(
              Stream.make(exitCode === 0 ? "" : "fatal: index file corrupt"),
            ),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    return Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(0)),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(128)),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    });
  });

=======
  it.effect("reports running steps every 20 seconds and stops reporting when they finish", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const step = (name: string, seconds: number): Step<never> => ({
        name,
        run: Effect.sleep(`${seconds} seconds`).pipe(Effect.as({ ok: true, output: name })),
      });
      const run = yield* runSteps([step("test", 45), step("typecheck", 25), step("lint", 2)], {
        concurrency: 2,
        timeoutSeconds: 60,
      }).pipe(
        Effect.updateService(Console.Console, (console) => ({
          ...console,
          log: (...values) => logs.push(values.join(" ")),
        })),
        Effect.forkChild,
      );
      yield* TestClock.adjust("19 seconds");
      assert.deepStrictEqual(logs, []);
      yield* TestClock.adjust("26 seconds");
      yield* Fiber.join(run);
      yield* TestClock.adjust("40 seconds");
      assert.deepStrictEqual(logs, [
        "check:changed: running test (20s), typecheck (20s)",
        "\n> vp typecheck  pass  25.0s",
        "typecheck",
        "\n> vp lint  pass  2.0s",
        "lint",
        "check:changed: running test (40s)",
        "\n> vp test  pass  45.0s",
        "test",
      ]);
    }),
  );

  it.effect("stops the other steps when one fails and reports only the failure", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const results = yield* runSteps(
        [
          {
            name: "hangs",
            run: Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
            ),
          },
          { name: "fails", run: Effect.succeed({ ok: false, output: "error" }) },
        ],
        { concurrency: 3, timeoutSeconds: 10 },
      );

      assert.isTrue(interrupted);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [["fails", "FAIL", "0.0s"]],
      );
    }),
  );

  it.effect("interrupts a step at its timeout and reports TIMEOUT", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
            ),
          },
          { name: "passes", run: Effect.succeed({ ok: true, output: "" }) },
        ],
        { concurrency: 3, timeoutSeconds: 10 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(fiber);

      assert.isTrue(interrupted);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["passes", "pass", "0.0s"],
        ],
      );
    }),
  );

  it("runs the .github/scripts node:test files with node --test, not vitest", () => {
    assert.deepStrictEqual(
      splitTests([
        "apps/server/src/ws.test.ts",
        ".github/scripts/ci-changes.test.cjs",
        ".github\\scripts\\thread-transfer-report.test.cjs",
        "scripts/check-changed.test.ts",
      ]),
      {
        vitestTests: ["apps/server/src/ws.test.ts", "scripts/check-changed.test.ts"],
        nodeTests: [
          ".github/scripts/ci-changes.test.cjs",
          ".github\\scripts\\thread-transfer-report.test.cjs",
        ],
      },
    );
  });

  it.effect("fails instead of returning an empty file list when git exits nonzero", () => {
    const spawner = (exitCode: number) =>
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(exitCode === 0 ? "a.ts\nb.ts\n" : "")),
            stderr: Stream.encodeText(
              Stream.make(exitCode === 0 ? "" : "fatal: index file corrupt"),
            ),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    return Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(0)),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(128)),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    });
  });

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.
function fixture(remotes: Record<string, "A" | "B">) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-changed-")),
  );
  const commits: Record<string, string> = {};
  try {
    const write = (file: string, content: string) => {
      const path = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, content);
    };
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
    git("init");
    for (const name of ["A", "B", "C"]) {
      write(`${name}.txt`, name);
      git("add", ".");
      git("commit", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
    }
    for (const [remote, commit] of Object.entries(remotes)) {
      git("remote", "add", remote, NodePath.join(root, "missing"));
      git("update-ref", `refs/remotes/${remote}/main`, commits[commit]!);
    }
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    commits,
    root,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const inFixture = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
const compare = (root: string, ref: Option.Option<string>) => inFixture(comparisonBase(root, ref));

it.each(["upstream", "team/upstream"])(
  "compares against %s/main when the fork's origin/main lags it",
  async (remote) => {
    using project = fixture({ origin: "A", [remote]: "B" });
    const result = await compare(project.root, Option.none());
    assert.strictEqual(result.base, project.commits.B);
    assert.strictEqual(result.ref, remote + "/main");
  },
);

it("compares against an explicit ref instead of the closest remote main", async () => {
  using project = fixture({ origin: "A", upstream: "B" });
  const result = await compare(project.root, Option.some("origin/main"));
  assert.strictEqual(result.base, project.commits.A);
  assert.strictEqual(result.ref, "origin/main");
});

it("lists the ignored inputs that main's pathspecs list, without entering node_modules", async () => {
  using project = fixture({});
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, encoding: "utf8", env });
  const write = (file: string, content = "") => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(project.root, file), content);
  };
  write(".gitignore", "node_modules/\ndist/\n.generated/\n.env*\n*.gen.d.ts\nreplaced/\nskipped/");
  for (const file of ["replaced", "skipped"]) write(file);
  git("add", ".");
  git("commit", "-m", "files that directories replace");
  git("update-index", "--skip-worktree", "skipped");
  for (const file of ["replaced", "skipped"]) NodeFS.rmSync(NodePath.join(project.root, file));
  for (const file of [
    ".env.local",
    "src/types.gen.d.ts",
    "src/.generated/routes.ts",
    "dist/index.d.ts",
    "dist/node_modules/pkg/index.d.ts",
    "node_modules/pkg/index.d.ts",
    // A package folder left behind by a branch switch.
    "old/dist/a.d.ts",
    "old/node_modules/pkg/index.d.ts",
    "replaced/sub/a.d.ts",
    "skipped/a.d.ts",
  ])
    write(file);
  const command =
    "ls-files -o -i --exclude-standard -- :(glob)**/.generated/** :(glob)**/.astro/** :(glob)**/*.d.ts :(glob)**/.env* :(exclude,glob)**/node_modules/**";
  const old = git(...command.split(" "))
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.includeMembers(old, ["old/dist/a.d.ts", "replaced/sub/a.d.ts", "skipped/a.d.ts"]);
  assert.deepStrictEqual(await inFixture(ignoredCheckInputs(project.root)), old);
});

=======
// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.
function fixture(remotes: Record<string, "A" | "B">) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-changed-")),
  );
  const commits: Record<string, string> = {};
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  try {
    const write = (file: string, content: string) => {
      const path = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, content);
    };
    git("init");
    for (const name of ["A", "B", "C"]) {
      write(`${name}.txt`, name);
      git("add", ".");
      git("commit", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
    }
    for (const [remote, commit] of Object.entries(remotes)) {
      git("remote", "add", remote, NodePath.join(root, "missing"));
      git("update-ref", `refs/remotes/${remote}/main`, commits[commit]!);
    }
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    commits,
    git,
    root,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const inFixture = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
const compare = (root: string, ref: Option.Option<string>) => inFixture(comparisonBase(root, ref));

it("considers the configured push branch on each remote but leaves explicit refs unchanged", async () => {
  using project = fixture({ origin: "A", upstream: "A" });
  project.git("update-ref", "refs/remotes/upstream/fork/custom", project.commits.B!);
  const unconfigured = await compare(project.root, Option.none());
  assert.strictEqual(unconfigured.base, project.commits.A);
  assert.strictEqual(unconfigured.ref, "origin/main");

  project.git("config", "git-repo.pushBranch", "fork/custom");
  const configured = await compare(project.root, Option.none());
  assert.strictEqual(configured.base, project.commits.B);
  assert.strictEqual(configured.ref, "upstream/fork/custom");

  const explicit = await compare(project.root, Option.some("origin/main"));
  assert.strictEqual(explicit.base, project.commits.A);
  assert.strictEqual(explicit.ref, "origin/main");
});

it("selectPostPushTests: keeps the floor when the diff is empty", async () => {
  using project = fixture({});
  const floor = postPushTestFiles();
  const files = await inFixture(selectPostPushTests(project.root, Option.some("HEAD"), floor));
  assert.deepEqual(files, floor);
});

it("selectPostPushTests: adds changed upstream integration tests and adjacent integration tests", async () => {
  using project = fixture({ origin: "B" });
  const dir = "apps/server/src/orchestration-v2/Adapters";
  NodeFS.mkdirSync(NodePath.join(project.root, dir), { recursive: true });
  const changed = `${dir}/ClaudeAdapterV2.integration.test.ts`;
  const adjacent = `${dir}/CodexAdapterV2.integration.test.ts`;
  for (const file of [changed, adjacent, `${dir}/CodexAdapterV2.test.ts`]) {
    NodeFS.writeFileSync(NodePath.join(project.root, file), "");
  }
  project.git("add", ".");
  project.git("commit", "-m", "Add adapter tests");
  project.git("update-ref", "refs/remotes/origin/main", "HEAD");
  NodeFS.writeFileSync(NodePath.join(project.root, changed), "// changed");
  NodeFS.writeFileSync(NodePath.join(project.root, `${dir}/CodexAdapterV2.ts`), "");
  const floor = postPushTestFiles();
  const files = await inFixture(selectPostPushTests(project.root, Option.none(), floor));
  assert.deepEqual(files, [...floor, changed, adjacent]);
});

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
function launcherFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/changed-test-selection.ts",
    "scripts/fork-tests.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write("scripts/fork-known-failures.json", "[]\n");
  write("packages/contracts/src/fork/mobile-compat/mobile-compat.test.ts", "export {};\n");
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    const record = path.join(process.env.RECORDS, process.pid + '.json');
    fs.writeFileSync(record + '.tmp', JSON.stringify({ args, cwd: process.cwd() }));
    fs.renameSync(record + '.tmp', record);
    console.log('fixture stdout: ' + args[0]);
    console.error('fixture stderr: ' + args[0]);
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  git("update-ref", "refs/remotes/upstream/main", "HEAD");
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(failStep = "") {
      return NodeChildProcess.spawnSync(process.execPath, ["scripts/check-changed.ts", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        env: { ...env, TEMP: NodeOS.tmpdir(), RECORDS: records, FAIL_STEP: failStep },
      });
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records)
        .filter((file) => file.endsWith(".json"))
        .map((file) => JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8"))),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "lint")).toEqual({
    args: ["lint", "--no-error-on-unmatched-pattern", project.source],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "run" && args.includes("typecheck"))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: lint");
  expect(result.stdout).toContain("fixture stderr: lint");
});

<<<<<<< HEAD
it.each(["lint"])("reports a failing %s step with its output", (step) => {
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
it("lints an Astro component and runs knip when only it changed", () => {
  using project = launcherFixture();
  const page = "packages/example/Page.astro";
  project.write(page, "---\nconst title = 1;\n---\n<h1>{title}</h1>\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "lint")?.args).toEqual([
    "lint",
    "--no-error-on-unmatched-pattern",
    page,
  ]);
  const commands = calls.map(({ args }) => args);
  expect(commands).toContainEqual(["exec", "knip", "--include", "files"]);
  expect(commands).toContainEqual(["exec", "knip", "--exports"]);
});

it.each(["install", "lint"])("reports a failing %s step with its output", (step) => {
=======
it("lints an Astro component and runs knip when only it changed", () => {
  using project = launcherFixture();
  const page = "packages/example/Page.astro";
  project.write(page, "---\nconst title = 1;\n---\n<h1>{title}</h1>\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "lint")?.args).toEqual([
    "lint",
    "--no-error-on-unmatched-pattern",
    page,
  ]);
  const commands = calls.map(({ args }) => args);
  expect(commands).toContainEqual(["exec", "knip", "--include", "files"]);
  expect(commands).toContainEqual(["exec", "knip", "--exports"]);
});

it("applies the baseline exclusions for selected test files", () => {
  using project = launcherFixture();
  const file = "packages/example/value.test.ts";
  project.write(file, "export {};\n");
  project.write(
    "scripts/fork-known-failures.json",
    JSON.stringify([
      { file, test: "fails on baseline (macOS)", reason: "Reproduced upstream" },
      { file: "packages/example/other.test.ts", test: "elsewhere", reason: "Reproduced upstream" },
    ]),
  );
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const testCalls = project.calls().filter((call) => call.args[0] === "test");
  expect(testCalls.map((call) => call.args)).toContainEqual([
    "test",
    "run",
    "--passWithNoTests",
    "packages/contracts/src/fork/mobile-compat/mobile-compat.test.ts",
  ]);
  const args = testCalls.find((call) => call.args.includes(file))?.args ?? [];
  expect(args).toContain(file);
  expect(args).toContain("-t");
  const pattern = new RegExp(args[args.indexOf("-t") + 1]!);
  expect(pattern.test("suite fails on baseline (macOS)")).toBe(false);
  expect(pattern.test("suite elsewhere")).toBe(true);
});

it.each(["apps/server/src/fork", "packages/example"])(
  "does not run integration tests beside a change in %s",
  (dir) => {
    using project = launcherFixture();
    for (const name of ["value.ts", "value.test.ts", "value.test.ts.integration.test.ts"]) {
      project.write(`${dir}/${name}`, "export {};\n");
    }
    project.write(`${dir}/nested/other.integration.test.ts`, "export {};\n");
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const args = project
      .calls()
      .filter(({ args }) => args[0] === "test")
      .flatMap(({ args }) => args);
    expect(args).toContain(`${dir}/value.test.ts`);
    expect(args).not.toContain(`${dir}/`);
    expect(args.join(" ")).not.toMatch(/\.integration\.test\./);
  },
);

it.each(forkTestRoots)(
  "forkTestTimeLimit distinguishes slow fork tests from fast or upstream tests under %s",
  (dir) => {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
      import assert from "node:assert/strict";
      import { forkTestTimeLimit } from "./apps/server/src/fork/testTimeLimit.ts";
      const forkFile = ${JSON.stringify(`/repo/${dir}Example.test.ts`)};
      const upstreamFile = "/repo/apps/server/src/orchestration-v2/Example.test.ts";
      assert.throws(() => forkTestTimeLimit(forkFile, "slow case", 2001.2, 2000), {
        message: "slow case took 2001.2 ms (fork test limit: 2000 ms)",
      });
      forkTestTimeLimit(forkFile, "fast case", 1999, 2000);
      forkTestTimeLimit(upstreamFile, "slow upstream case", 2001, 2000);
    `,
      ],
      { cwd: NodePath.join(import.meta.dirname, ".."), encoding: "utf8", env },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  },
);

it.each(["install", "lint"])("reports a failing %s step with its output", (step) => {
>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  if (step === "install") {
    const install = project.calls().find(({ args }) => args[0] === "install");
    expect(install?.args, result.stdout + result.stderr).toEqual([
      "install",
      "--lockfile-only",
      "--ignore-scripts",
    ]);
    expect(install?.cwd).not.toBe(project.root);
  }
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  const summary = result.stdout.slice(result.stdout.indexOf("check:changed summary"));
  expect(summary).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  lint");
  expect(summary).not.toContain("pass  ");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});
