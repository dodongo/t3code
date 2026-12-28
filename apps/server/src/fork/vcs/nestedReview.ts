import type { GitCommandError } from "@t3tools/contracts/git";
import type {
  ReviewDiffFileContentsInput,
  ReviewDiffFileStat,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type { ExecuteGitResult } from "../../vcs/GitVcsDriver.ts";
import { WORKSPACE_GIT_HARDENED_CONFIG_ARGS } from "../../vcs/VcsProcess.ts";
import {
  extractAliasedWorktreePrefix,
  formatWorktreeDisplayPrefix,
  isNumberedWorktreePath,
  readWorktreeBranchName,
  unaliasWorktreeDisplayPath,
} from "../../vcs/worktreeDisplayPath.ts";

type Diff = {
  readonly stdout: string;
  readonly stdoutTruncated: boolean;
  readonly files: ReadonlyArray<ReviewDiffFileStat>;
};
type ReadContents = (
  input: ReviewDiffFileContentsInput,
  root: string,
) => Effect.Effect<string, GitCommandError>;

type Dependencies = {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: {
      readonly allowNonZeroExit?: boolean;
      readonly maxOutputBytes: number;
      readonly env?: NodeJS.ProcessEnv | undefined;
      readonly appendTruncationMarker?: boolean;
    },
  ) => Effect.Effect<ExecuteGitResult, GitCommandError>;
  readonly isPathWithinRoot: (root: string, candidate: string) => boolean;
  readonly isUnbornHeadStderr: (stderr: string) => boolean;
  readonly readEmptyTreeHash: (cwd: string) => Effect.Effect<string, GitCommandError>;
  readonly parseReviewNumstat: (stdout: string) => ReviewDiffFileStat[];
  readonly metadataLimit: number;
  readonly prepareUntrackedReviewIndex: (
    cwd: string,
    pathArgs: readonly string[],
    onlyPath: string | undefined,
    extractNestedRepos: boolean,
    config: readonly string[],
  ) => Effect.Effect<
    { readonly env: NodeJS.ProcessEnv | undefined } | null,
    GitCommandError,
    Scope.Scope
  >;
};

const combineNestedPaths = (tracked: readonly string[], untracked: readonly string[]) =>
  Array.from(new Set([...tracked, ...untracked])).toSorted((left, right) =>
    left.localeCompare(right),
  );

const make = ({
  fileSystem,
  path,
  executeGit,
  isPathWithinRoot,
  isUnbornHeadStderr,
  readEmptyTreeHash,
  parseReviewNumstat,
  metadataLimit,
  prepareUntrackedReviewIndex,
}: Dependencies) => {
  const appendReviewPatch = (existing: string, next: string) => {
    if (next.length === 0) return existing;
    if (existing.length === 0) return next;
    return existing.endsWith("\n") ? `${existing}${next}` : `${existing}\n${next}`;
  };

  const splitUntracked = Effect.fn("NestedReview.splitUntracked")(function* (
    cwd: string,
    matched: readonly string[],
  ) {
    const nestedCandidates: string[] = [];
    const paths: string[] = [];
    for (const candidate of matched) {
      if (candidate.endsWith("/")) {
        const normalized = candidate.slice(0, -1);
        if (normalized.length > 0) nestedCandidates.push(normalized);
      } else {
        paths.push(candidate);
      }
    }
    const untrackedNestedRepos: string[] = [];
    if (nestedCandidates.length === 0) return { paths: matched, untrackedNestedRepos };
    const checks = yield* Effect.forEach(
      nestedCandidates,
      (repoPath) =>
        fileSystem.exists(path.join(cwd, repoPath, ".git")).pipe(
          Effect.orElseSucceed(() => false),
          Effect.map((isRepo) => ({ repoPath, isRepo })),
        ),
      { concurrency: 16 },
    );
    for (const { repoPath, isRepo } of checks) {
      if (isRepo) untrackedNestedRepos.push(repoPath);
      else paths.push(`${repoPath}/`);
    }
    return { paths, untrackedNestedRepos };
  });

  const listTrackedGitlinkPaths = Effect.fn("listTrackedGitlinkPaths")(function* (
    repositoryRoot: string,
  ) {
    const stageResult = yield* executeGit(
      "GitVcsDriver.listNestedRepositories.stage",
      repositoryRoot,
      [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "ls-files", "--stage", "-z"],
      { allowNonZeroExit: true, maxOutputBytes: metadataLimit },
    ).pipe(Effect.orElseSucceed(() => null));
    if (stageResult === null || stageResult.exitCode !== 0 || stageResult.stdoutTruncated) {
      return [] as ReadonlyArray<string>;
    }
    const candidates = new Set<string>();
    for (const record of stageResult.stdout.split("\0")) {
      if (!record.startsWith("160000 ")) continue;
      const tabIndex = record.indexOf("\t");
      if (tabIndex === -1) continue;
      const repoPath = record.slice(tabIndex + 1);
      if (repoPath.length > 0) candidates.add(repoPath);
    }
    if (candidates.size === 0) return [] as ReadonlyArray<string>;
    const sorted = Array.from(candidates).toSorted((left, right) => left.localeCompare(right));
    return yield* Effect.filter(
      sorted,
      (repoPath) =>
        fileSystem
          .exists(path.join(repositoryRoot, repoPath, ".git"))
          .pipe(Effect.orElseSucceed(() => false)),
      { concurrency: 16 },
    );
  });

  const findNestedRepositoryForPath = Effect.fn("findNestedRepositoryForPath")(function* (
    repositoryRoot: string,
    relativePath: string,
  ) {
    const realRelativePath = unaliasWorktreeDisplayPath(relativePath);
    const parts = realRelativePath.split("/");
    if (parts.length < 2) return null;
    let prefix = "";
    for (let index = 0; index < parts.length - 1; index++) {
      const part = parts[index]!;
      if (part.length === 0) continue;
      prefix = prefix.length === 0 ? part : `${prefix}/${part}`;
      const nestedCwd = path.resolve(repositoryRoot, prefix);
      if (!isPathWithinRoot(repositoryRoot, nestedCwd)) return null;
      const isRepo = yield* fileSystem
        .exists(path.join(nestedCwd, ".git"))
        .pipe(Effect.orElseSucceed(() => false));
      if (isRepo) {
        return {
          nestedPath: prefix,
          nestedCwd,
          innerPath: parts.slice(index + 1).join("/"),
          displayPrefix: extractAliasedWorktreePrefix(relativePath, prefix),
        };
      }
    }
    return null;
  });

  const readNestedRepositoryUncommittedDiff = Effect.fn("readNestedRepositoryUncommittedDiff")(
    function* (
      repositoryRoot: string,
      nestedPath: string,
      options: {
        readonly ignoreWhitespace: boolean;
        readonly metadataOnly: boolean;
        readonly patchLimit: number;
        readonly trackedOnly: boolean;
        readonly skipStatusCheck?: boolean;
        readonly displayPrefix?: string;
        readonly file?: {
          readonly innerPath: string;
          readonly innerPreviousPath: string | null;
        };
      },
    ) {
      const nestedCwd = path.join(repositoryRoot, nestedPath);
      let hasUntracked = true;
      if (!options.file && !options.skipStatusCheck) {
        const statusResult = yield* executeGit(
          "GitVcsDriver.nestedReviewDiff.status",
          nestedCwd,
          [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "status", "--porcelain=v1", "-z"],
          { allowNonZeroExit: true, maxOutputBytes: metadataLimit },
        );
        if (statusResult.exitCode !== 0 || statusResult.stdout.length === 0) {
          return {
            files: [] as ReviewDiffFileStat[],
            stdout: "",
            stdoutTruncated: false,
          };
        }
        hasUntracked = statusResult.stdout.split("\0").some((entry) => entry.startsWith("?? "));
      }
      const displayPrefix =
        options.displayPrefix ??
        (isNumberedWorktreePath(nestedPath)
          ? formatWorktreeDisplayPrefix(
              nestedPath,
              yield* readWorktreeBranchName(nestedCwd, fileSystem, path),
            )
          : nestedPath);
      const nestedDiffArgs = [
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "-c",
        "diff.relative=false",
        "-c",
        "diff.suppressBlankEmpty=false",
        "diff",
        "--no-renames",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--submodule=short",
        `--src-prefix=a/${displayPrefix}/`,
        `--dst-prefix=b/${displayPrefix}/`,
        ...(options.ignoreWhitespace ? ["--ignore-all-space"] : []),
      ];
      const nestedPathArgs = options.file
        ? [
            options.file.innerPath,
            ...(options.file.innerPreviousPath ? [options.file.innerPreviousPath] : []),
          ].map((filePath) => `:(top,literal)${filePath}`)
        : [];
      return yield* Effect.gen(function* () {
        const untracked =
          options.trackedOnly || (!options.file && !hasUntracked)
            ? { env: undefined, omitted: false }
            : yield* prepareUntrackedReviewIndex(
                nestedCwd,
                nestedPathArgs,
                options.file?.innerPath,
                false,
                WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
              );
        const statArgs = [...nestedDiffArgs, "--raw", "--numstat", "-z"];
        let statResult = yield* executeGit(
          "GitVcsDriver.nestedReviewDiff.stat",
          nestedCwd,
          [...statArgs, "HEAD", "--", ...nestedPathArgs],
          {
            allowNonZeroExit: true,
            maxOutputBytes: metadataLimit,
            env: untracked?.env,
          },
        );
        let resolvedRef = "HEAD";
        if (statResult.exitCode !== 0 && isUnbornHeadStderr(statResult.stderr)) {
          resolvedRef = yield* readEmptyTreeHash(nestedCwd);
          statResult = yield* executeGit(
            "GitVcsDriver.nestedReviewDiff.unbornStat",
            nestedCwd,
            [...statArgs, resolvedRef, "--", ...nestedPathArgs],
            {
              allowNonZeroExit: true,
              maxOutputBytes: metadataLimit,
              env: untracked?.env,
            },
          );
        }
        if (statResult.exitCode !== 0) {
          return {
            files: [] as ReviewDiffFileStat[],
            stdout: "",
            stdoutTruncated: false,
          };
        }
        const files = parseReviewNumstat(statResult.stdout).map((file) => ({
          ...file,
          path: `${displayPrefix}/${file.path}`,
          previousPath: file.previousPath === null ? null : `${displayPrefix}/${file.previousPath}`,
        }));
        if (options.metadataOnly || files.length === 0) {
          return { files, stdout: "", stdoutTruncated: false };
        }
        if (options.patchLimit <= 0) {
          return { files, stdout: "", stdoutTruncated: true };
        }
        const patch = yield* executeGit(
          "GitVcsDriver.nestedReviewDiff.patch",
          nestedCwd,
          [...nestedDiffArgs, "--patch", resolvedRef, "--", ...nestedPathArgs],
          {
            maxOutputBytes: options.patchLimit,
            appendTruncationMarker: true,
            env: untracked?.env,
          },
        );
        return {
          files,
          stdout: patch.stdout,
          stdoutTruncated: patch.stdoutTruncated,
        };
      }).pipe(Effect.scoped);
    },
  );

  const readNestedUncommittedDiffs = Effect.fn("readNestedUncommittedDiffs")(function* (
    repositoryRoot: string,
    nestedRepos: ReadonlyArray<string>,
    options: {
      readonly ignoreWhitespace: boolean;
      readonly metadataOnly: boolean;
      readonly patchLimit: number;
      readonly trackedOnly: boolean;
    },
  ) {
    if (nestedRepos.length === 0) {
      return { files: [] as ReviewDiffFileStat[], stdout: "", stdoutTruncated: false };
    }
    const statResults = yield* Effect.forEach(
      nestedRepos,
      (nestedPath) =>
        readNestedRepositoryUncommittedDiff(repositoryRoot, nestedPath, {
          ignoreWhitespace: options.ignoreWhitespace,
          metadataOnly: true,
          patchLimit: 0,
          trackedOnly: options.trackedOnly,
        }).pipe(
          Effect.map((result) => ({ nestedPath, files: result.files })),
          Effect.orElseSucceed(() => ({ nestedPath, files: [] as ReviewDiffFileStat[] })),
        ),
      { concurrency: 8 },
    );
    const dirtyNested = statResults.filter((result) => result.files.length > 0);
    const files = dirtyNested.flatMap((result) => result.files);
    if (options.metadataOnly || dirtyNested.length === 0) {
      return { files, stdout: "", stdoutTruncated: false };
    }
    let stdout = "";
    let stdoutTruncated = false;
    let remainingBytes = options.patchLimit;
    for (const entry of dirtyNested) {
      if (remainingBytes <= 0) {
        stdoutTruncated = true;
        break;
      }
      const patchResult = yield* readNestedRepositoryUncommittedDiff(
        repositoryRoot,
        entry.nestedPath,
        {
          ignoreWhitespace: options.ignoreWhitespace,
          metadataOnly: false,
          patchLimit: remainingBytes,
          trackedOnly: options.trackedOnly,
          skipStatusCheck: true,
        },
      ).pipe(
        Effect.orElseSucceed(() => ({ files: entry.files, stdout: "", stdoutTruncated: false })),
      );
      stdout = appendReviewPatch(stdout, patchResult.stdout);
      remainingBytes -= Buffer.byteLength(patchResult.stdout);
      if (patchResult.stdoutTruncated) {
        stdoutTruncated = true;
        break;
      }
    }
    return { files, stdout, stdoutTruncated };
  });

  const readTotals = Effect.fn("NestedReview.readTotals")(function* (
    cwd: string,
    trackedNestedRepos: readonly string[],
    untrackedNestedRepos: readonly string[],
  ) {
    let insertions = 0;
    let deletions = 0;
    const nestedRepos = combineNestedPaths(trackedNestedRepos, untrackedNestedRepos);
    if (nestedRepos.length > 0) {
      const nested = yield* readNestedUncommittedDiffs(cwd, nestedRepos, {
        ignoreWhitespace: false,
        metadataOnly: true,
        patchLimit: 0,
        trackedOnly: false,
      });
      for (const file of nested.files) {
        insertions += file.additions;
        deletions += file.deletions;
      }
    }
    return { insertions, deletions };
  });

  const previewFile = Effect.fn("NestedReview.previewFile")(function* (
    cwd: string,
    input: ReviewDiffPreviewInput,
    currentBranch: string | null,
    dirtyRef: string | null,
    review: { readonly baseRef: string | null; readonly mergeBase: string | null },
    patchLimit: number,
    hashDiff: (
      diff: string,
      files: readonly ReviewDiffFileStat[],
    ) => Effect.Effect<string, GitCommandError>,
  ) {
    if (input.file) {
      const nestedFile = yield* findNestedRepositoryForPath(cwd, input.file.path);
      if (nestedFile !== null) {
        const unaliasedPreviousPath =
          input.file.previousPath === null
            ? null
            : unaliasWorktreeDisplayPath(input.file.previousPath);
        const innerPreviousPath =
          unaliasedPreviousPath !== null &&
          unaliasedPreviousPath.startsWith(`${nestedFile.nestedPath}/`)
            ? unaliasedPreviousPath.slice(nestedFile.nestedPath.length + 1)
            : null;
        const nestedResult = yield* readNestedRepositoryUncommittedDiff(
          cwd,
          nestedFile.nestedPath,
          {
            ignoreWhitespace: input.ignoreWhitespace === true,
            metadataOnly: false,
            patchLimit,
            trackedOnly: input.trackedOnly === true,
            ...(nestedFile.displayPrefix === undefined
              ? {}
              : { displayPrefix: nestedFile.displayPrefix }),
            file: { innerPath: nestedFile.innerPath, innerPreviousPath },
          },
        );
        const emptyResult = {
          stdout: "",
          stdoutTruncated: false,
          files: [] as ReviewDiffFileStat[],
        };
        const dirtyForFile = dirtyRef === null ? emptyResult : nestedResult;
        const baseForFile = review.mergeBase === null ? emptyResult : nestedResult;
        const [dirtyDiffHash, baseDiffHash] = yield* Effect.all([
          hashDiff(dirtyForFile.stdout, dirtyForFile.files),
          hashDiff(baseForFile.stdout, baseForFile.files),
        ]);
        const sources: ReviewDiffPreviewSource[] = [
          {
            id: "working-tree",
            kind: "working-tree",
            title: "Uncommitted",
            baseRef: "HEAD",
            headRef: null,
            diff: dirtyForFile.stdout,
            files: dirtyForFile.files,
            diffHash: dirtyDiffHash,
            truncated: dirtyForFile.stdoutTruncated,
          },
          {
            id: "branch-range",
            kind: "branch-range",
            title: review.baseRef ? `Changes vs ${review.baseRef}` : "Changes",
            baseRef: review.baseRef,
            headRef: currentBranch ?? "HEAD",
            diff: baseForFile.stdout,
            files: baseForFile.files,
            diffHash: baseDiffHash,
            truncated: baseForFile.stdoutTruncated,
          },
        ];
        return {
          cwd: input.cwd,
          generatedAt: yield* DateTime.now,
          sources: input.sourceKind
            ? sources.filter((source) => source.kind === input.sourceKind)
            : sources,
          ...(input.trackedOnly ? { incomplete: true } : {}),
        };
      }
    }
  });

  const mergePreview = Effect.fn("NestedReview.mergePreview")(function* (
    cwd: string,
    input: ReviewDiffPreviewInput,
    nestedRepos: readonly string[],
    dirtyRef: string | null,
    mergeBase: string | null,
    dirty: Diff,
    base: Diff,
    metadataOnly: boolean,
    patchLimit: number,
  ) {
    const outerBytes = Math.min(
      dirtyRef === null ? Number.POSITIVE_INFINITY : Buffer.byteLength(dirty.stdout),
      mergeBase === null ? Number.POSITIVE_INFINITY : Buffer.byteLength(base.stdout),
    );
    const nestedPatchLimit =
      nestedRepos.length === 0 || metadataOnly
        ? 0
        : Math.max(0, patchLimit - (Number.isFinite(outerBytes) ? outerBytes : 0));
    const nested =
      nestedRepos.length === 0
        ? { files: [] as ReviewDiffFileStat[], stdout: "", stdoutTruncated: false }
        : yield* readNestedUncommittedDiffs(cwd, nestedRepos, {
            ignoreWhitespace: input.ignoreWhitespace === true,
            metadataOnly,
            patchLimit: nestedPatchLimit,
            trackedOnly: input.trackedOnly === true,
          });
    const merge = (ref: string | null, outer: typeof dirty) => {
      if (ref === null) return outer;
      const mergedFiles =
        nested.files.length === 0
          ? outer.files
          : [...outer.files, ...nested.files].toSorted((left, right) =>
              left.path.localeCompare(right.path),
            );
      const outerPatchBytes = Buffer.byteLength(outer.stdout);
      const includeNestedPatch =
        !metadataOnly && !outer.stdoutTruncated && outerPatchBytes < patchLimit;
      const mergedStdout = includeNestedPatch
        ? appendReviewPatch(outer.stdout, nested.stdout)
        : outer.stdout;
      const truncated =
        outer.stdoutTruncated ||
        nested.stdoutTruncated ||
        (!metadataOnly && nested.files.length > 0 && !includeNestedPatch);
      return { stdout: mergedStdout, stdoutTruncated: truncated, files: mergedFiles };
    };
    return [merge(dirtyRef, dirty), merge(mergeBase, base)] as const;
  });

  const readContents = Effect.fn("NestedReview.readContents")(function* (
    repositoryRoot: string,
    input: ReviewDiffFileContentsInput,
    readReviewFileAtRevision: (
      input: ReviewDiffFileContentsInput,
      revision: string,
      path: string,
    ) => Effect.Effect<string, GitCommandError>,
    readWorkingTreeReviewFile: ReadContents,
  ) {
    const targetPath = input.changeType === "deleted" ? input.oldPath : input.newPath;
    const nestedTarget = yield* findNestedRepositoryForPath(repositoryRoot, targetPath);
    if (nestedTarget !== null) {
      const unaliasedOldPath = unaliasWorktreeDisplayPath(input.oldPath);
      const unaliasedNewPath = unaliasWorktreeDisplayPath(input.newPath);
      const nestedOldPath = unaliasedOldPath.startsWith(`${nestedTarget.nestedPath}/`)
        ? unaliasedOldPath.slice(nestedTarget.nestedPath.length + 1)
        : nestedTarget.innerPath;
      const nestedNewPath = unaliasedNewPath.startsWith(`${nestedTarget.nestedPath}/`)
        ? unaliasedNewPath.slice(nestedTarget.nestedPath.length + 1)
        : nestedTarget.innerPath;
      const nestedInput: ReviewDiffFileContentsInput = {
        ...input,
        cwd: nestedTarget.nestedCwd,
        oldPath: nestedOldPath,
        newPath: nestedNewPath,
      };
      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new"
            ? Effect.succeed("")
            : readReviewFileAtRevision(nestedInput, "HEAD", nestedOldPath),
          input.changeType === "deleted"
            ? Effect.succeed("")
            : readWorkingTreeReviewFile(nestedInput, nestedTarget.nestedCwd),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }
  });

  return {
    splitUntracked,
    listTrackedGitlinkPaths,
    excludePathspecs: (nestedPaths: readonly string[]) =>
      nestedPaths.map((nestedPath) => `:(exclude,top,literal)${nestedPath}`),
    combineNestedPaths,
    readTotals,
    previewFile,
    mergePreview,
    readContents,
  };
};

export class NestedReviewHooks extends Context.Service<NestedReviewHooks, typeof make>()(
  "t3/fork/vcs/nestedReview/NestedReviewHooks",
) {
  static readonly layer = Layer.succeed(this, make);
}
