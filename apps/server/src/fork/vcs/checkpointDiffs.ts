import { VcsProcessExitError, VcsProcessOutputLimitError } from "@t3tools/contracts/vcs";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CHECKPOINT_DIFF_MAX_OUTPUT_BYTES } from "../../vcs/VcsDriver.ts";
import {
  formatWorktreeDisplayPrefix,
  isNumberedWorktreePath,
  readWorktreeBranchName,
  unaliasWorktreeDisplayPath,
} from "../../vcs/worktreeDisplayPath.ts";
import { parseGitmodulesPaths } from "../../workspace/WorkspaceFolders.ts";
import { CheckpointDiffHooks } from "./CheckpointDiffHooks.ts";

const GITLINK_MODE = "160000";
const NESTED_REPOSITORY_DIFF_MAX_FILES = 50;
const WORKTREE_BRANCH_TRAILER = "T3-Worktree-Branch";
const WORKTREE_BRANCH_TRAILER_PATTERN = new RegExp(`^${WORKTREE_BRANCH_TRAILER}: (.+)$`, "gm");

function parseRecordedWorktreeBranches(message: string): Map<string, string> {
  const branches = new Map<string, string>();
  for (const match of message.matchAll(WORKTREE_BRANCH_TRAILER_PATTERN)) {
    const raw = match[1]?.trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === "string" &&
        typeof parsed[1] === "string" &&
        parsed[0].length > 0 &&
        parsed[1].length > 0
      ) {
        branches.set(parsed[0], parsed[1]);
      }
    } catch {
      continue;
    }
  }
  return branches;
}

export const layer = Layer.succeed(CheckpointDiffHooks, ({ execute, fileSystem, path }) => {
  const resolveNestedRepositoryDiffs = Effect.fn("GitVcsDriver.resolveNestedRepositoryDiffs")(
    function* (cwd: string, from: string, to: string, exclude: ReadonlyArray<string>) {
      const operation = "GitVcsDriver.checkpoints.diffCheckpoints";
      const raw = yield* execute({
        operation,
        cwd,
        args: [
          "-c",
          "diff.relative=false",
          "diff",
          "--raw",
          "-z",
          "--no-abbrev",
          "--no-renames",
          "--no-ext-diff",
          `${from}^{commit}`,
          `${to}^{commit}`,
          ...(exclude.length === 0 ? [] : ["--", ":(top)", ...exclude]),
        ],
        maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        outputMode: "error",
      });
      const records = raw.stdout.split("\0");
      const gitlinks: Array<{ path: string; from: string | null; to: string }> = [];
      for (let index = 0; index + 1 < records.length; index += 2) {
        const [oldMode = "", newMode = "", oldObject = "", newObject = ""] = (records[index] ?? "")
          .slice(1)
          .split(" ");
        if (newMode !== GITLINK_MODE || (oldMode !== GITLINK_MODE && !/^0+$/.test(oldMode))) {
          continue;
        }
        gitlinks.push({
          path: records[index + 1] ?? "",
          from: oldMode === GITLINK_MODE ? oldObject : null,
          to: newObject,
        });
      }
      if (gitlinks.length === 0) return [];

      const topLevel = (yield* execute({
        operation,
        cwd,
        args: ["rev-parse", "--show-toplevel"],
      })).stdout.replace(/\r?\n$/, "");
      const submodules = new Set(
        parseGitmodulesPaths(
          yield* fileSystem.readFileString(path.join(topLevel, ".gitmodules")).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "NotFound",
              () => Effect.succeed(""),
            ),
          ),
        ),
      );
      const recordedWorktreeBranches = gitlinks.some((gitlink) =>
        isNumberedWorktreePath(gitlink.path),
      )
        ? yield* execute({
            operation,
            cwd,
            args: ["show", "-s", "--format=%B", `${to}^{commit}`],
            allowNonZeroExit: true,
          }).pipe(
            Effect.map((result) =>
              result.exitCode === 0
                ? parseRecordedWorktreeBranches(result.stdout)
                : new Map<string, string>(),
            ),
            Effect.orElseSucceed(() => new Map<string, string>()),
          )
        : new Map<string, string>();
      const nestedGit = (nestedCwd: string, args: ReadonlyArray<string>) =>
        execute({ operation, cwd: nestedCwd, args }).pipe(
          Effect.map((result) => result.stdout.trimEnd()),
        );
      const ancestryExitCode = (nestedCwd: string, ancestor: string, descendant: string) =>
        execute({
          operation,
          cwd: nestedCwd,
          args: ["merge-base", "--is-ancestor", ancestor, descendant],
          allowNonZeroExit: true,
        }).pipe(Effect.map((result) => result.exitCode));
      const defaultBranchTip = (nestedCwd: string) =>
        nestedGit(nestedCwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD"]).pipe(
          Effect.catch(() =>
            nestedGit(nestedCwd, ["worktree", "list", "--porcelain"]).pipe(
              Effect.map((list) => /^HEAD (\S+)$/m.exec(list)?.[1] ?? ""),
            ),
          ),
        );
      const nestedDiffs = yield* Effect.forEach(
        gitlinks,
        (gitlink) =>
          Effect.gen(function* () {
            const submodule = submodules.has(gitlink.path);
            const nestedCwd = path.join(topLevel, gitlink.path);
            const previous = gitlink.from;
            if (submodule && previous === null) return null;
            const checkoutPresent =
              previous === null ||
              (yield* fileSystem
                .exists(path.join(nestedCwd, ".git"))
                .pipe(Effect.orElseSucceed(() => false)));
            const summary = (reason: string, statFrom: string | null, forkPoint: string | null) =>
              previous === null
                ? null
                : { kind: "summary" as const, previous, reason, statFrom, forkPoint };
            const unreadable = summary("commit not readable", null, null);
            const change = yield* Effect.gen(function* () {
              if (previous !== null) {
                if (!checkoutPresent) return unreadable;
                const exitCode = yield* ancestryExitCode(nestedCwd, previous, gitlink.to);
                if (exitCode === 1) {
                  return summary(
                    "history rewritten (rebased or reset)",
                    submodule ? null : previous,
                    null,
                  );
                }
                if (exitCode !== 0) return unreadable;
              }
              const commitCount = nestedGit(nestedCwd, [
                "rev-list",
                "--count",
                `${previous}..${gitlink.to}`,
              ]).pipe(
                Effect.map((count) => `${count} new ${count === "1" ? "commit" : "commits"}`),
              );
              if (submodule) return summary(yield* commitCount, null, null);
              const forkPoint = yield* defaultBranchTip(nestedCwd).pipe(
                Effect.flatMap((tip) => nestedGit(nestedCwd, ["merge-base", gitlink.to, tip])),
                Effect.orElseSucceed(() => null),
              );
              const forkPointFollowsFrom =
                previous !== null &&
                forkPoint !== null &&
                forkPoint !== gitlink.to &&
                (yield* ancestryExitCode(nestedCwd, previous, forkPoint)) === 0;
              const isLinkedWorktree = Effect.map(
                nestedGit(nestedCwd, ["rev-parse", "--git-dir", "--git-common-dir"]),
                (dirs) => {
                  const [gitDir = "", commonDir = ""] = dirs.split("\n");
                  return path.resolve(nestedCwd, gitDir) !== path.resolve(nestedCwd, commonDir);
                },
              );
              const start =
                forkPoint === gitlink.to && (yield* isLinkedWorktree)
                  ? gitlink.to
                  : previous === null || forkPointFollowsFrom
                    ? forkPoint
                    : previous;
              if (start === null) return null;
              const changed = yield* nestedGit(nestedCwd, [
                "diff",
                "--name-only",
                "-z",
                "--no-renames",
                "--no-ext-diff",
                `${start}^{commit}`,
                `${gitlink.to}^{commit}`,
              ]);
              const fileCount = changed.split("\0").filter((file) => file !== "").length;
              if (fileCount > NESTED_REPOSITORY_DIFF_MAX_FILES) {
                return previous === null ? null : summary(yield* commitCount, start, forkPoint);
              }
              return { kind: "patch" as const, from: start, forkPoint };
            }).pipe(Effect.orElseSucceed(() => unreadable));
            if (change === null) return null;

            const numberedWorktree = isNumberedWorktreePath(gitlink.path);
            let branch = recordedWorktreeBranches.get(gitlink.path) ?? null;
            if (
              checkoutPresent &&
              branch === null &&
              (numberedWorktree || change.kind === "summary")
            ) {
              const currentBranch = yield* readWorktreeBranchName(nestedCwd, fileSystem, path);
              if (currentBranch !== null) {
                const currentHead = yield* nestedGit(nestedCwd, [
                  "rev-parse",
                  "--verify",
                  "--quiet",
                  "HEAD",
                ]).pipe(Effect.orElseSucceed(() => ""));
                const onCurrentBranch =
                  currentHead === gitlink.to ||
                  (currentHead !== "" &&
                    gitlink.to !== change.forkPoint &&
                    (yield* ancestryExitCode(nestedCwd, gitlink.to, currentHead).pipe(
                      Effect.orElseSucceed(() => null),
                    )) === 0);
                if (onCurrentBranch) branch = currentBranch;
              }
              if (branch === null) {
                const pointing = yield* nestedGit(nestedCwd, [
                  "for-each-ref",
                  "--points-at",
                  gitlink.to,
                  "--format=%(refname:short)",
                  "refs/heads/",
                ]).pipe(
                  Effect.map((stdout) =>
                    stdout
                      .split("\n")
                      .map((line) => line.trim())
                      .filter((line) => line.length > 0),
                  ),
                  Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
                );
                branch =
                  pointing.find((name) => name !== "main" && name !== "master") ??
                  pointing[0] ??
                  null;
              }
            }
            return {
              ...change,
              path: gitlink.path,
              displayPath: formatWorktreeDisplayPrefix(gitlink.path, branch),
              branch,
              cwd: nestedCwd,
              to: gitlink.to,
            };
          }),
        { concurrency: 4 },
      );
      return nestedDiffs.filter((nested) => nested !== null);
    },
  );

  const branchTrailers: ReturnType<CheckpointDiffHooks["Service"]>["branchTrailers"] = ({
    operation,
    cwd,
    baseDir,
    indexConfig,
    commitEnv,
  }) => {
    return execute({
      operation,
      cwd,
      args: [...indexConfig, "ls-files", "--cached", "--stage", "-z", "--", "*.worktrees/*"],
      env: commitEnv,
      allowNonZeroExit: true,
    }).pipe(
      Effect.flatMap((result) => {
        if (result.exitCode !== 0 || result.stdout.length === 0) {
          return Effect.succeed([] as ReadonlyArray<string>);
        }
        const numberedPaths = result.stdout.split("\0").flatMap((record) => {
          const tab = record.indexOf("\t");
          if (tab <= 0) return [];
          const mode = record.slice(0, record.indexOf(" "));
          const entryPath = record.slice(tab + 1);
          return mode === GITLINK_MODE && isNumberedWorktreePath(entryPath) ? [entryPath] : [];
        });
        return Effect.forEach(
          numberedPaths,
          (entryPath) =>
            readWorktreeBranchName(path.join(baseDir, entryPath), fileSystem, path).pipe(
              Effect.map((branch) =>
                branch !== null
                  ? `${WORKTREE_BRANCH_TRAILER}: ${JSON.stringify([entryPath, branch])}`
                  : null,
              ),
            ),
          { concurrency: 4 },
        ).pipe(Effect.map((items) => items.filter((item): item is string => item !== null)));
      }),
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
    );
  };

  const render: ReturnType<CheckpointDiffHooks["Service"]>["render"] = Effect.fnUntraced(
    function* ({ input, fromRevision, toRevision, diffExclusions, rootPrefixArgs, diffArgs }) {
      const operation = "GitVcsDriver.checkpoints.diffCheckpoints";
      const nestedPrefixes = (prefix: string) => [
        "--no-renames",
        `--src-prefix=a/${prefix}/`,
        `--dst-prefix=b/${prefix}/`,
      ];
      const nestedDiffs = yield* resolveNestedRepositoryDiffs(
        input.cwd,
        fromRevision,
        toRevision,
        diffExclusions,
      ).pipe(Effect.orElseSucceed(() => []));
      const normalizedFilePaths = input.filePaths?.map(unaliasWorktreeDisplayPath);
      const nestedFilePaths = (prefix: string) =>
        normalizedFilePaths === undefined || normalizedFilePaths.includes(prefix)
          ? undefined
          : normalizedFilePaths
              .filter((file) => file.startsWith(`${prefix}/`))
              .map((file) => file.slice(prefix.length + 1));
      const rootFilePaths = normalizedFilePaths?.filter(
        (file) =>
          !nestedDiffs.some((range) => file === range.path || file.startsWith(`${range.path}/`)),
      );
      const maxBytes = input.maxOutputBytes ?? CHECKPOINT_DIFF_MAX_OUTPUT_BYTES;
      let remainingBytes = maxBytes;
      const runDiff = Effect.fn("GitVcsDriver.checkpoints.runDiff")(function* (
        cwd: string,
        args: ReadonlyArray<string>,
      ) {
        const result = yield* execute({
          operation,
          cwd,
          args,
          allowNonZeroExit: true,
          maxOutputBytes: remainingBytes,
          outputMode: input.format === "numstat" ? "error" : "truncate",
        });
        if (result.exitCode !== 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git diff",
            cwd,
            exitCode: result.exitCode,
            detail: result.stderr.trim() || "Checkpoint ref is unavailable for diff operation.",
          });
        }
        remainingBytes -= Buffer.byteLength(result.stdout);
        return result.stdout;
      });

      // Paths are repository-relative, while cwd can be a subdirectory.
      const rootPathspec = [
        ...(rootFilePaths ?? []).map((file) => `:(top,literal)${file}`),
        ...nestedDiffs.map((range) => `:(exclude,top,literal)${range.path}`),
        ...diffExclusions,
      ];
      let diff =
        rootFilePaths?.length === 0
          ? ""
          : yield* runDiff(input.cwd, [
              ...diffArgs(fromRevision, toRevision, rootPrefixArgs),
              ...(rootPathspec.length === 0 ? [] : ["--", ...rootPathspec]),
            ]);
      for (const range of nestedDiffs) {
        const filePaths = nestedFilePaths(range.path);
        if (remainingBytes <= 0 || filePaths?.length === 0) continue;
        const pathspec =
          filePaths === undefined
            ? []
            : ["--", ...filePaths.map((file) => `:(top,literal)${file}`)];
        if (range.kind === "summary") {
          if (input.format === "numstat") {
            const entry = `0\t0\t${range.path}\0`;
            remainingBytes -= Buffer.byteLength(entry);
            if (remainingBytes < 0) {
              return yield* new VcsProcessOutputLimitError({
                operation,
                command: "git diff",
                cwd: input.cwd,
                stream: "stdout",
                maxBytes,
                observedBytes: maxBytes - remainingBytes,
              });
            }
            diff += entry;
            continue;
          }
          const stat =
            range.statFrom === null
              ? null
              : yield* execute({
                  operation,
                  cwd: range.cwd,
                  args: [
                    ...diffArgs(range.statFrom, range.to, nestedPrefixes(range.path), "numstat"),
                    ...pathspec,
                  ],
                  maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
                  outputMode: "truncate",
                }).pipe(Effect.orElseSucceed(() => null));
          const reason =
            stat === null && range.statFrom !== null ? "commit not readable" : range.reason;
          const branch =
            range.branch === null ? "" : ` (branch ${quoteGitPatchPath(range.branch)})`;
          const lines = [
            `+Checkout ${quoteGitPatchPath(range.path)}${branch}: ${range.previous.slice(0, 12)} → ${range.to.slice(0, 12)}; ${reason}\n`,
          ];
          if (stat !== null) {
            for (const record of stat.stdout.split("\0").slice(0, -1)) {
              const fields = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
              if (fields?.[3] === undefined) continue;
              const counts = fields[1] === "-" ? "binary" : `+${fields[1]} -${fields[2]}`;
              lines.push(`+  ${counts}  ${quoteGitPatchPath(fields[3])}\n`);
            }
            if (stat.stdoutTruncated) lines.push("+  Additional files omitted\n");
          }
          const beforePath = quoteGitPatchPath(`a/${range.path}`);
          const afterPath = quoteGitPatchPath(`b/${range.path}`);
          const summaryPatch = `diff --git ${beforePath} ${afterPath}\n--- ${beforePath}\n+++ ${afterPath}\n@@ -0,0 +1,${lines.length} @@\n${lines.join("")}`;
          const bytes = Buffer.from(summaryPatch);
          diff +=
            bytes.length <= remainingBytes
              ? summaryPatch
              : new TextDecoder().decode(bytes.subarray(0, remainingBytes), { stream: true });
          remainingBytes -= Math.min(bytes.length, remainingBytes);
          continue;
        }
        const nestedDiff = yield* runDiff(range.cwd, [
          ...diffArgs(range.from, range.to, nestedPrefixes(range.displayPath)),
          ...pathspec,
        ]);
        diff +=
          input.format === "numstat"
            ? nestedDiff.replace(/(^|\0)(\d+|-)\t(\d+|-)\t/g, `$1$2\t$3\t${range.displayPath}/`)
            : nestedDiff;
      }
      return diff;
    },
  );

  return { branchTrailers, render };
});
