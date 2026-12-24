import {
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const makeDelegationWorkspace = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDriver = yield* GitVcsDriver.GitVcsDriver;

  const validateCwd = Effect.fnUntraced(function* (input: OrchestratorMcpDelegateTaskInput) {
    const { cwd: requestedCwd } = input;
    if (requestedCwd !== undefined) {
      if (input.isolation === "worktree") {
        return yield* failure('cwd cannot be used with isolation "worktree".');
      }
      if (input.target?.environmentId !== undefined) {
        return yield* failure("cwd cannot be used with target.environmentId.");
      }
      if (!path.isAbsolute(requestedCwd)) {
        return yield* failure("cwd must be an absolute directory path.");
      }
    }
    return requestedCwd;
  });

  const checkCwd = Effect.fnUntraced(function* (
    requestedCwd: string | undefined,
    isolation: OrchestratorMcpDelegateTaskInput["isolation"],
  ) {
    if (requestedCwd !== undefined) {
      if (isolation === "worktree") {
        return yield* failure("cwd cannot be used with a worktree profile.");
      }
      const directory = yield* fileSystem
        .stat(requestedCwd)
        .pipe(
          Effect.mapError((error) =>
            failure(
              error.reason._tag === "NotFound"
                ? `cwd "${requestedCwd}" does not exist.`
                : `Unable to access cwd "${requestedCwd}".`,
            ),
          ),
        );
      if (directory.type !== "Directory") {
        return yield* failure(`cwd "${requestedCwd}" is not a directory.`);
      }
    }
  });

  const readCheckout = (requestedCwd: string | undefined) =>
    requestedCwd === undefined ? Effect.undefined : readGitCheckout(requestedCwd);

  const readGitCheckout = Effect.fnUntraced(
    function* (requestedCwd: string) {
      const gitContext = {
        cwd: requestedCwd,
        operation: "OrchestratorMcpService.delegateTask.branch",
      };
      const inWorkTree = yield* gitDriver
        .execute({
          ...gitContext,
          args: ["rev-parse", "--is-inside-work-tree"],
        })
        .pipe(
          Effect.map(({ stdout }) => stdout.trim() === "true"),
          Effect.catchIf(
            (error) => error.reason === "not_a_repository",
            () => Effect.succeed(false),
          ),
        );
      const branch = inWorkTree
        ? yield* gitDriver
            .execute({
              ...gitContext,
              args: ["symbolic-ref", "--quiet", "HEAD"],
            })
            .pipe(
              Effect.map(({ stdout }) => {
                const ref = stdout.trim();
                return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
              }),
              Effect.catchIf(
                (error) => error.exitCode === 1,
                () => Effect.succeed(null),
              ),
            )
        : null;
      return {
        worktreePath:
          requestedCwd === requestedCwd.trimEnd() ? requestedCwd : `${requestedCwd}${path.sep}`,
        branch,
      };
    },
    (effect, requestedCwd) =>
      effect.pipe(
        Effect.mapError(() =>
          failure(`Unable to read the checkout branch in cwd "${requestedCwd}".`),
        ),
      ),
  );

  return { validateCwd, checkCwd, readCheckout };
});
