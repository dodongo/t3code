import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const integrationTestFile = /\.integration\.test\.[cm]?[jt]sx?$/;

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

// Fails on a nonzero exit: an empty file list from a broken index would
// otherwise pass as "no changes". quotePath=false keeps non-ASCII paths as real
// paths instead of quoted escapes.
export const git = Effect.fn("checkChanged.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});
export const gitLines = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, args).pipe(Effect.map((stdout) => stdout.toString().split("\n").filter(Boolean)));

export const comparisonBase = Effect.fn("checkChanged.comparisonBase")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : yield* Effect.gen(function* () {
        const [remotes, config] = yield* Effect.all(
          [
            gitLines(root, ["remote"]),
            git(root, ["config", "--get", "--default", "", "git-repo.pushBranch"]),
          ],
          { concurrency: 2 },
        );
        const pushBranch = config.toString().trim();
        const branches =
          pushBranch === "" || pushBranch === "main" ? ["main"] : ["main", pushBranch];
        return remotes.flatMap((remote) =>
          branches.map((branch) => {
            const ref = `${remote}/${branch}`;
            return { ref, rev: `refs/remotes/${ref}` };
          }),
        );
      });
  let closest: { ref: string; base: string; ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* git(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString().trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number((yield* git(root, ["rev-list", "--count", base + "..HEAD"])).toString());
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      "check:changed: no merge base with " + tried + ". Run git fetch or pass a ref.",
    );
  }
  return closest;
});

// CI's lint and knip also read Astro components' frontmatter.
export const codeFile = /\.(?:[cm]?[jt]sx?|astro)$/;

export const workingChanges = Effect.fn("checkChanged.workingChanges")(function* (
  root: string,
  base: string,
) {
  const [changedFiles, untrackedFiles] = yield* Effect.all(
    [
      gitLines(root, ["diff", "--name-only", "--no-renames", base, "--"]),
      gitLines(root, ["ls-files", "--others", "--exclude-standard"]),
    ],
    { concurrency: 2 },
  );
  return {
    changedFiles,
    untrackedFiles,
    files: [...new Set([...changedFiles, ...untrackedFiles])].sort(),
  };
});

export const selectAdjacentTests = Effect.fn("checkChanged.selectAdjacentTests")(function* (
  root: string,
  code: ReadonlyArray<string>,
  isSelected: (file: string) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tests = new Set(code.filter(isSelected));
  for (const file of code) {
    const dir = path.dirname(file);
    const prefix = `${path.basename(file).replace(codeFile, "")}.`;
    for (const entry of yield* fs.readDirectory(path.join(root, dir))) {
      const candidate = path.join(dir, entry).replaceAll("\\", "/");
      if (entry.startsWith(prefix) && isSelected(candidate)) tests.add(candidate);
    }
  }
  return tests;
});

export const selectPostPushTests = Effect.fn("checkChanged.selectPostPushTests")(function* (
  root: string,
  ref: Option.Option<string>,
  floor: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { base } = yield* comparisonBase(root, ref);
  const { files } = yield* workingChanges(root, base);
  const present = yield* Effect.filter(files, (file) => fs.exists(path.join(root, file)));
  const integration = yield* selectAdjacentTests(
    root,
    present.filter((file) => codeFile.test(file)),
    (file) => integrationTestFile.test(file),
  );
  return [...new Set([...floor, ...integration])];
});
