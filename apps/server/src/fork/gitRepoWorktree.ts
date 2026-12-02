import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { type ProcessRunOutput, ProcessRunner } from "../processRunner.ts";
import { type ForkHooks, ForkRefusal } from "./ForkHooks.ts";

export const makePrepareDelegationWorkspace = Effect.gen(function* () {
  const { run } = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const identity = yield* Effect.serviceOption(ServerEnvironmentIdentity);
  const prepare: NonNullable<ForkHooks["Service"]["prepareDelegationWorkspace"]> = Effect.fn(
    "fork.prepareDelegationWorkspace",
  )(function* ({ profile, cwd, parentThreadId }) {
    if (profile?.gitRepoWorktree !== true) return;
    if (cwd === undefined) {
      return yield* new ForkRefusal({
        message: "gitRepoWorktree requires the parent worktree as cwd.",
      });
    }
    const parent = yield* fs
      .realPath(cwd)
      .pipe(
        Effect.mapError(
          (error) =>
            new ForkRefusal({ message: `Unable to resolve parent worktree: ${error.message}` }),
        ),
      );
    const runCommand = (command: string, args: ReadonlyArray<string>, operation: string) =>
      run({ command, args, cwd: parent }).pipe(
        Effect.mapError((error) => new ForkRefusal({ message: `${operation}: ${error.message}` })),
      );
    const checkExit = (
      { code, stdout, stderr }: ProcessRunOutput,
      operation: string,
    ): Effect.Effect<string, ForkRefusal> =>
      code === 0
        ? Effect.succeed(stdout)
        : Effect.fail(
            new ForkRefusal({ message: `${operation} failed (${code}): ${stderr.trim()}` }),
          );
    const execute = (command: string, args: ReadonlyArray<string>, operation: string) =>
      runCommand(command, args, operation).pipe(
        Effect.flatMap((result) => checkExit(result, operation)),
      );
    const listWorktrees = execute(
      "git",
      ["worktree", "list", "--porcelain", "-z"],
      "List Git worktrees",
    ).pipe(Effect.map((output) => output.split("\0\0").map((entry) => entry.split("\0"))));
    const entries = yield* listWorktrees;
    const lock = entries
      .find((entry) => entry[0] === `worktree ${parent}`)
      ?.find((field) => field.startsWith("locked "));
    const parentOwner = lock?.match(/^locked owner=(\S+) /)?.[1];
    if (parentOwner === undefined || !/\bclaimed=\d+ change=/.test(lock ?? "")) {
      return yield* new ForkRefusal({
        message: "cwd must be a locked git-repo worktree with an owner.",
      });
    }
    const status = yield* execute(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      "Check parent worktree status",
    );
    if (status !== "") {
      return yield* new ForkRefusal({
        message: "The parent worktree is dirty. Commit its changes before delegating.",
      });
    }
    const head = (yield* execute(
      "git",
      ["rev-parse", "--verify", "HEAD"],
      "Read parent HEAD",
    )).trim();
    const id = yield* Random.nextIntBetween(0, 0xffffffff);
    const owner = `child-${id.toString(16).padStart(8, "0")}`;
    const gitRepo = (lockOwner: string, args: ReadonlyArray<string>) =>
      runCommand(
        "env",
        ["-u", "T3CODE_THREAD_ID", `GIT_REPO_OWNER=${lockOwner}`, "git-repo", ...args],
        `git-repo ${args[0]}`,
      );
    const directory = path.join(
      (yield* HostProcess.Environment).XDG_STATE_HOME ||
        path.join(yield* HostProcess.HomeDirectory, ".local", "state"),
      "t3-code",
      "git-repo-owners",
    );
    const ownerFile = path.join(directory, owner);
    if (Option.isNone(identity)) {
      return yield* new ForkRefusal({ message: "The server environment identity is unavailable." });
    }
    const environmentId = yield* identity.value.getEnvironmentId;
    const ownerFileError = (error: { message: string }) =>
      new ForkRefusal({ message: `Unable to update git-repo owner file: ${error.message}` });
    yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(ownerFileError));
    const removeOwner = fs.remove(ownerFile, { force: true }).pipe(Effect.mapError(ownerFileError));
    yield* Effect.scoped(
      Effect.gen(function* () {
        const temp = yield* fs.makeTempFileScoped({ directory });
        yield* fs.writeFileString(temp, `${parentThreadId}\n${environmentId}\n`);
        yield* fs.link(temp, ownerFile);
      }),
    ).pipe(Effect.mapError(ownerFileError));
    const logRetainedMapping = (cause: Cause.Cause<ForkRefusal>) =>
      Effect.logError(`Keeping git-repo owner mapping ${ownerFile}: ${Cause.pretty(cause)}`);
    const started = yield* gitRepo(owner, [
      "start",
      `agent/${owner}`,
      "--repo",
      parent,
      "--from",
      head,
      "--parent",
      parentOwner,
    ]).pipe(Effect.onError(logRetainedMapping));
    if (!started.timedOut && started.code !== null && started.code !== 0) {
      yield* removeOwner.pipe(Effect.catch((error) => Effect.logError(error.message)));
    }
    const stdout = yield* checkExit(started, "git-repo start").pipe(
      Effect.onError((cause) => (started.code === null ? logRetainedMapping(cause) : Effect.void)),
    );
    const release = (child: string) =>
      gitRepo(parentOwner, ["release", child]).pipe(
        Effect.flatMap((result) => checkExit(result, "git-repo release")),
        Effect.andThen(removeOwner),
      );
    const child = stdout
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .at(-1);
    if (
      started.stdoutTruncated ||
      started.stdoutInvalidUtf8 ||
      child === undefined ||
      !path.isAbsolute(child) ||
      path.normalize(child) === parent
    ) {
      yield* Effect.gen(function* () {
        const lockedChildren = (yield* listWorktrees).filter((fields) =>
          fields.some((field) => field.startsWith(`locked owner=${owner} parent=${parentOwner} `)),
        );
        const childPath =
          lockedChildren.length === 1
            ? lockedChildren[0]?.[0]?.slice("worktree ".length)
            : undefined;
        if (childPath === undefined || !path.isAbsolute(childPath) || childPath === parent) {
          return yield* new ForkRefusal({
            message: "Could not identify the child lock for rollback.",
          });
        }
        yield* release(childPath);
      }).pipe(Effect.onError(logRetainedMapping), Effect.ignore);
      return yield* new ForkRefusal({
        message: "git-repo start did not return an absolute child worktree path.",
      });
    }
    return { cwd: child, rollback: release(child) };
  });
  return prepare;
});
