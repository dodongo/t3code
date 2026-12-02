import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import { ServerEnvironmentIdentity } from "../environment/ServerEnvironment.ts";
import { ProcessRunner } from "../processRunner.ts";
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
    const execute = (command: string, args: ReadonlyArray<string>, operation: string) =>
      run({ command, args, cwd: parent }).pipe(
        Effect.mapError((error) => new ForkRefusal({ message: `${operation}: ${error.message}` })),
        Effect.flatMap(({ code, stdout, stderr }) =>
          code === 0
            ? Effect.succeed(stdout)
            : Effect.fail(
                new ForkRefusal({ message: `${operation} failed (${code}): ${stderr.trim()}` }),
              ),
        ),
      );
    const entries = (yield* execute(
      "git",
      ["worktree", "list", "--porcelain", "-z"],
      "List Git worktrees",
    )).split("\0\0");
    const lock = entries
      .find((entry) => entry.split("\0", 1)[0] === `worktree ${parent}`)
      ?.split("\0")
      .find((field) => field.startsWith("locked "));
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
    const id = yield* Random.nextIntBetween(0, 0x100000000);
    const owner = `child-${id.toString(16).padStart(8, "0")}`;
    const gitRepo = (args: ReadonlyArray<string>) =>
      execute(
        "env",
        ["-u", "T3CODE_THREAD_ID", `GIT_REPO_OWNER=${owner}`, "git-repo", ...args],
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
    const stdout = yield* gitRepo([
      "start",
      `agent/${owner}`,
      "--repo",
      parent,
      "--from",
      head,
      "--parent",
      parentOwner,
    ]);
    const child = stdout
      .replace(/\r?\n$/, "")
      .split(/\r?\n/)
      .at(-1);
    if (child === undefined || !path.isAbsolute(child) || path.normalize(child) === parent) {
      return yield* new ForkRefusal({
        message: "git-repo start did not return an absolute child worktree path.",
      });
    }
    const rollback = gitRepo(["release", child]).pipe(
      Effect.ensuring(
        fs
          .remove(ownerFile, { force: true })
          .pipe(Effect.catch((error) => Effect.logError(ownerFileError(error).message))),
      ),
      Effect.asVoid,
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const temp = yield* fs.makeTempFileScoped({ directory });
        yield* fs.writeFileString(temp, `${parentThreadId}\n${environmentId}\n`);
        yield* fs.rename(temp, ownerFile);
      }),
    ).pipe(
      Effect.mapError(ownerFileError),
      Effect.onError(() => rollback.pipe(Effect.catch((error) => Effect.logError(error.message)))),
    );
    return { cwd: child, rollback };
  });
  return prepare;
});
