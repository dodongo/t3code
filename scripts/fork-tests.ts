// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off globalTimers:off
// Runs the fork's own tests: test files added or renamed since the upstream release tag, within
// the pre-push budget. It refuses a Node major other than package.json's engines and stops a run
// that goes idle. Upstream's tests are upstream's to maintain, so the fork never runs them.
//
//   node scripts/fork-tests.ts
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const root = NodePath.resolve(import.meta.dirname, "..");

/** Wall-clock budget for the whole run. A slower run fails the push. */
export const gateBudgetMs = 60_000;
/** Per-test limit, stretched only while the machine is overloaded. */
export const gateTestLimitMs = 2_000;
const idleLimitMs = 30_000;
const testFile = /\.test\.[cm]?[jt]sx?$/;
const contractTestFile = /\.contract\.test\.[cm]?[jt]sx?$/;

/**
 * The fork's own tests: test files added or renamed since the upstream release tag, except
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
  });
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

function runTests(
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  stop: AbortSignal,
): Promise<number> {
  return new Promise((resolve, reject) => {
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
    stop.addEventListener("abort", killGroup, { once: true });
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
      stop.removeEventListener("abort", killGroup);
      resolve(code ?? 1);
    });
  });
}

async function main(argv: ReadonlyArray<string>): Promise<number> {
  if (argv.length > 0) throw new Error("Usage: node scripts/fork-tests.ts");
  requireEnginesNode();
  const started = performance.now();
  const base = gitOutput(["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD"]).trim();
  const files = forkTestFiles(
    gitOutput(["diff", "--name-status", "-z", "--find-renames", "--diff-filter=AR", base, "HEAD"]),
  );
  if (files.length === 0) throw new Error(`No fork test files found since ${base}.`);
  const budget = AbortSignal.timeout(gateBudgetMs);
  const code = await runTests(
    ["test", "run", "--reporter=verbose", "--fileParallelism", "--maxWorkers=50%", ...files],
    {
      ...testEnvironment(process.env),
      FORK_TEST_LIMIT_MS: String(gateTestLimitMs),
      T3CODE_RENDER_REPORT_DIR: NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-renders-")),
    },
    budget,
  );
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (budget.aborted) {
    console.error(
      `fork-tests: the fork's ${files.length} test files ran past the ${gateBudgetMs / 1000} s budget; make the slowest ones faster.`,
    );
    return 1;
  }
  console.log(
    `fork-tests: ${files.length} fork test files since ${base}: exit ${code}, ${seconds}s`,
  );
  return code;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
