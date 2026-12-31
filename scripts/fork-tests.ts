// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date, effecttsgo/global-timers -- The CLI runs test processes under Node and measures their runtime.
// Runs the fork's own tests: test files added or renamed since the last merged upstream commit,
// within the pre-push budget. After a sync, --sync also runs upstream's tests for the files the fork
// changes, minus the ones in fork-sync-skips.json, within the same budget. From the files in
// fork-slow-tests.json it runs only the listed tests. It refuses a Node major other than
// package.json's engines and stops a run that goes idle.
//
//   node scripts/fork-tests.ts          the fork's own tests, as pre-push runs them
//   node scripts/fork-tests.ts --real   the fork's browser tests and tests tagged "real", which pre-push skips
//   node scripts/fork-tests.ts --sync   also upstream's quick tests for fork-changed files
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { parseSync, Visitor } from "vite-plus";

const root = NodePath.resolve(import.meta.dirname, "..");

/** Wall-clock budget for the whole run. A slower run fails the push. */
export const gateBudgetMs = 60_000;
/** Budget for the browser tests and the tests tagged "real", which run after landing. */
export const realBudgetMs = 300_000;
/** Per-test limit, stretched only while the machine is overloaded. */
export const gateTestLimitMs = 2_000;
const gateIdleLimitMs = 30_000;
/** Longer than the server tests' 120 s timeout, so that timeout names the test that hangs. */
const realIdleLimitMs = 150_000;
const testFile = /\.test\.[cm]?[jt]sx?$/;
/** The files apps/web/vite.config.ts runs in Chromium. */
const browserTestFile = /^apps\/web\/src\/.*\.browser\.test\.tsx?$/;
const contractTestFile = /\.contract\.test\.[cm]?[jt]sx?$/;
const sourceExtension = /\.[cm]?[jt]sx?$/;

export interface SyncSkip {
  readonly file: string;
  readonly test: string;
  readonly reason: string;
}

/**
 * The fork's own tests: test files added or renamed since the last merged upstream commit, except
 * contract tests, which check a real external tool such as an installed CLI.
 */
export function forkTestFiles(nameStatus: string): ReadonlyArray<string> {
  const fields = nameStatus.split("\0").filter(Boolean);
  const files: Array<string> = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index]!;
    const paths = status.startsWith("R") ? 2 : 1;
    const path = fields[index + paths];
    if (path === undefined) throw new Error(`Truncated git diff entry: ${status}`);
    const added = status === "A" || status.startsWith("R");
    if (added && testFile.test(path) && !contractTestFile.test(path)) files.push(path);
    index += paths + 1;
  }
  return files.sort();
}

/** Vitest locates parameterized tests at the second call. Chromium requires a title filter. */
export function sharedForkTests(diff: string, read: (file: string) => string) {
  const locations: string[] = [];
  const browserFiles = new Set<string>();
  const browserPatterns: string[] = [];
  for (const patch of diff.split(/^\+\+\+ b\//m).slice(1)) {
    const file = patch.slice(0, patch.indexOf("\n"));
    if (!testFile.test(file) || contractTestFile.test(file)) continue;
    const added = new Set<number>();
    for (const hunk of patch.matchAll(/^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(hunk[1]);
      const count = Number(hunk[2] ?? 1);
      for (let line = start; line < start + count; line++) added.add(line);
    }
    const source = read(file);
    const parsed = parseSync(file, source);
    if (parsed.errors.length > 0)
      throw new Error(`Cannot parse ${file}: ${parsed.errors[0]?.message}`);
    const lineAt = (offset: number) => source.slice(0, offset).split("\n").length;
    new Visitor({
      CallExpression({ callee, arguments: args }) {
        if (args.length < 2) return;
        const wrapped =
          callee.type === "CallExpression" &&
          callee.callee.type === "Identifier" &&
          callee.callee.name === "realTest"
            ? callee.arguments[0]
            : callee;
        if (wrapped === undefined) return;
        const factory = wrapped.type === "CallExpression" ? wrapped.callee : wrapped;
        const name = source.slice(factory.start, factory.end);
        if (!/^(?:it|test)(?:\.(?:effect|live|scoped))?(?:\.(?:each|skipIf|runIf))?$/.test(name))
          return;
        if (name.endsWith(".each") || name.endsWith(".skipIf") || name.endsWith(".runIf")) {
          if (wrapped === factory) return;
        }
        const first = lineAt(factory.start);
        const last = lineAt(callee.end);
        if (!added.has(first) && !Array.from(added).some((n) => n > first && n <= last)) return;
        if (!browserTestFile.test(file)) {
          locations.push(`${file}:${last}`);
          return;
        }
        const title = args[0];
        if (title?.type !== "Literal" || typeof title.value !== "string") {
          throw new Error(`Expected a static browser title at ${file}:${last}`);
        }
        browserFiles.add(file);
        browserPatterns.push(title.value.split(/%\w/).map(escapeRegExp).join(".*"));
      },
    }).visit(parsed.program);
  }
  return { locations, browserFiles: [...browserFiles], browserPatterns };
}

/**
 * Upstream's tests for the files the fork changes: upstream test files the fork modified, and
 * upstream test files beside a modified source file whose name starts with that file's stem,
 * such as `Foo.test.ts` and `Foo.integration.test.ts` for `Foo.ts`. Contract tests stay out.
 */
export function upstreamTestFilesForChanges(
  modified: ReadonlyArray<string>,
  upstreamFiles: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const testsByDirectory = new Map<string, Array<string>>();
  for (const file of upstreamFiles) {
    if (!testFile.test(file) || contractTestFile.test(file)) continue;
    const directory = NodePath.posix.dirname(file);
    testsByDirectory.set(directory, [...(testsByDirectory.get(directory) ?? []), file]);
  }
  const selected = new Set<string>();
  for (const file of modified) {
    if (testFile.test(file)) {
      if (!contractTestFile.test(file)) selected.add(file);
      continue;
    }
    const name = NodePath.posix.basename(file);
    if (!sourceExtension.test(name)) continue;
    const prefix = `${name.replace(sourceExtension, "")}.`;
    for (const test of testsByDirectory.get(NodePath.posix.dirname(file)) ?? []) {
      if (NodePath.posix.basename(test).startsWith(prefix)) selected.add(test);
    }
  }
  return [...selected].sort();
}

export function readSyncSkips(raw: string): ReadonlyArray<SyncSkip> {
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry) =>
        typeof entry?.file === "string" &&
        typeof entry?.test === "string" &&
        typeof entry?.reason === "string",
    )
  ) {
    throw new Error("fork-sync-skips.json must be an array of { file, test, reason }");
  }
  return parsed;
}

export interface SlowUpstreamTests {
  readonly file: string;
  readonly tests: ReadonlyArray<string>;
}

/** Slow upstream test files and the few tests --sync runs from each. Fails when one is gone. */
export function readSlowTests(
  raw: string,
  readUpstreamTest: (file: string) => string,
): ReadonlyArray<SlowUpstreamTests> {
  const parsed: unknown = JSON.parse(raw);
  if (
    !Array.isArray(parsed) ||
    !parsed.every(
      (entry) =>
        typeof entry?.file === "string" &&
        Array.isArray(entry.tests) &&
        entry.tests.every((test: unknown) => typeof test === "string" && test !== ""),
    )
  ) {
    throw new Error("fork-slow-tests.json must be an array of { file, tests }");
  }
  for (const { file, tests } of parsed as ReadonlyArray<SlowUpstreamTests>) {
    const source = readUpstreamTest(file);
    const missing = tests.filter((test) => !source.includes(test));
    if (missing.length > 0) throw new Error(`${file} has no test named: ${missing.join(", ")}`);
  }
  return parsed;
}

/** A vitest `-t` pattern that matches only the listed tests. */
export function onlyPattern(slow: ReadonlyArray<SlowUpstreamTests>): string {
  return slow.flatMap(({ tests }) => tests.map(escapeRegExp)).join("|");
}

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A vitest `-t` pattern that matches every test except the skipped ones. */
export function skipPattern(skips: ReadonlyArray<SyncSkip>): string {
  return `^(?![\\s\\S]*(?:${skips.map((skip) => escapeRegExp(skip.test)).join("|")}))[\\s\\S]*$`;
}

/**
 * The Vitest filters of each concurrent run. Browser tests need Chromium, so they run after landing
 * with the tests tagged "real" and never before a push.
 */
export function gateSelections(
  real: boolean,
  files: ReadonlyArray<string>,
  shared: ReturnType<typeof sharedForkTests>,
): ReadonlyArray<ReadonlyArray<string>> {
  const tagged = [
    `--tagsFilter=${real ? "real" : "!real"}`,
    ...files.filter((file) => !browserTestFile.test(file)),
    ...shared.locations,
  ];
  if (!real) return [tagged];
  const browserFiles = files.filter((file) => browserTestFile.test(file));
  return [
    tagged,
    ...(browserFiles.length === 0 ? [] : [browserFiles]),
    ...(shared.browserFiles.length === 0
      ? []
      : [[...shared.browserFiles, "-t", shared.browserPatterns.join("|")]]),
  ];
}

/** The environment for the test run, without ambient GitHub credentials. */
export function testEnvironment(inherited: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const name of [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
  ]) {
    delete env[name];
  }
  return env;
}

function gitOutput(args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited with ${result.status}: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function requireEnginesNode(): void {
  const manifest = JSON.parse(NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"));
  const wanted = String(manifest.engines.node).split(".")[0];
  const running = process.versions.node.split(".")[0];
  if (wanted !== running) {
    throw new Error(
      `Node ${process.versions.node} is running, but package.json wants ${manifest.engines.node}. Run with: mise exec node@${wanted} -- node scripts/fork-tests.ts`,
    );
  }
}

async function runTests(
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  idleLimitMs: number,
  stop?: AbortSignal,
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const child = NodeChildProcess.spawn(NodePath.join(root, "node_modules/.bin/vp"), args, {
      cwd: root,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    child.on("error", reject);
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    };
    stop?.addEventListener("abort", killGroup, { once: true });
    let lastOutput = Date.now();
    child.stdout.on("data", (chunk) => {
      lastOutput = Date.now();
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      lastOutput = Date.now();
      process.stderr.write(chunk);
    });
    const watchdog = setInterval(() => {
      if (Date.now() - lastOutput < idleLimitMs || child.pid === undefined) return;
      clearInterval(watchdog);
      console.error(`fork-tests: no output for ${idleLimitMs / 1000}s; stopping the run.`);
      killGroup();
    }, 1000);
    child.on("close", (code) => {
      clearInterval(watchdog);
      stop?.removeEventListener("abort", killGroup);
      resolve(code ?? 1);
    });
  });
}

function nulSeparated(output: string): ReadonlyArray<string> {
  return output.split("\0").filter(Boolean);
}

async function runSync(base: string, forkFiles: ReadonlyArray<string>): Promise<number> {
  const skips = readSyncSkips(
    NodeFS.readFileSync(NodePath.join(root, "scripts/fork-sync-skips.json"), "utf8"),
  );
  const upstreamFiles = nulSeparated(gitOutput(["ls-tree", "-r", "-z", "--name-only", base]));
  for (const { file } of skips) {
    if (!upstreamFiles.includes(file)) throw new Error(`Sync skip names no upstream test: ${file}`);
  }
  const changed = upstreamTestFilesForChanges(
    nulSeparated(
      gitOutput(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=M", base, "HEAD"]),
    ),
    upstreamFiles,
  );
  const slow = readSlowTests(
    NodeFS.readFileSync(NodePath.join(root, "scripts/fork-slow-tests.json"), "utf8"),
    (file) => {
      if (!upstreamFiles.includes(file))
        throw new Error(`Slow test names no upstream test: ${file}`);
      return NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    },
  );
  const slowFiles = new Set(slow.map(({ file }) => file));
  const upstream = changed.filter((file) => !slowFiles.has(file));
  const started = performance.now();
  const budget = AbortSignal.timeout(gateBudgetMs);
  const run = (pattern: string | undefined, workers: string, files: ReadonlyArray<string>) =>
    runTests(
      [
        "test",
        "run",
        "--reporter=verbose",
        "--fileParallelism",
        `--maxWorkers=${workers}`,
        ...(pattern === undefined ? [] : ["-t", pattern]),
        ...files,
      ],
      testEnvironment(process.env),
      gateIdleLimitMs,
      budget,
    );
  const sampled = slow.filter(({ tests }) => tests.length > 0);
  const [mainCode, slowCode] = await Promise.all([
    run(skips.length === 0 ? undefined : skipPattern(skips), "50%", [...forkFiles, ...upstream]),
    sampled.length === 0
      ? 0
      : run(
          onlyPattern(sampled),
          "25%",
          sampled.map(({ file }) => file),
        ),
  ]);
  if (budget.aborted) {
    console.error(
      `fork-tests: --sync ran past the ${gateBudgetMs / 1000} s budget; list the slowest upstream files in fork-slow-tests.json.`,
    );
    return 1;
  }
  const code = mainCode || slowCode;
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  console.log(
    `fork-tests: ${forkFiles.length} fork and ${upstream.length} upstream test files since ${base}, selected tests from ${slow.length} slow files, ${skips.length} skipped tests: exit ${code}, ${seconds}s`,
  );
  return code;
}

async function main(argv: ReadonlyArray<string>): Promise<number> {
  const sync = argv.length === 1 && argv[0] === "--sync";
  const real = argv.length === 1 && argv[0] === "--real";
  if (argv.length > 0 && !sync && !real)
    throw new Error("Usage: node scripts/fork-tests.ts [--sync | --real]");
  const budgetMs = real ? realBudgetMs : gateBudgetMs;
  requireEnginesNode();
  const started = performance.now();
  const base = gitOutput(["merge-base", "HEAD", "upstream/main"]).trim();
  const files = forkTestFiles(
    gitOutput(["diff", "--name-status", "-z", "--find-renames", "--diff-filter=AR", base, "HEAD"]),
  );
  if (files.length === 0) throw new Error(`No fork test files found since ${base}.`);
  if (sync) return runSync(base, files);
  const shared = sharedForkTests(
    gitOutput(["diff", "--diff-filter=M", "-U0", base, "HEAD", "--", "*.test.*"]),
    (file) => NodeFS.readFileSync(NodePath.join(root, file), "utf8"),
  );
  const budget = AbortSignal.timeout(budgetMs);
  const env = {
    ...testEnvironment(process.env),
    ...(real ? {} : { FORK_TEST_LIMIT_MS: String(gateTestLimitMs) }),
  };
  const selections = gateSelections(real, files, shared);
  const codes = await Promise.all(
    selections.map((filters, index) =>
      runTests(
        [
          "test",
          "run",
          "--reporter=verbose",
          "--fileParallelism",
          "--pool=threads",
          `--maxWorkers=${index === 0 ? Math.min(9, Math.ceil(NodeOS.availableParallelism() * 0.65)) : 2}`,
          ...filters,
        ],
        env,
        real ? realIdleLimitMs : gateIdleLimitMs,
        budget,
      ),
    ),
  );
  const code = codes.find((exit) => exit !== 0) ?? 0;
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (budget.aborted) {
    console.error(
      `fork-tests: the fork's ${files.length} test files ran past the ${budgetMs / 1000} s budget; make the slowest ones faster.`,
    );
    return 1;
  }
  console.log(
    `fork-tests: ${files.length} fork test files, ${shared.locations.length} shared locations and ${shared.browserPatterns.length} shared browser cases since ${base}: exit ${code}, ${seconds}s`,
  );
  return code;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
