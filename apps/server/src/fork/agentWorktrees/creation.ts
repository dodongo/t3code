import { GitCommandError } from "@t3tools/contracts/git";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { worktreeRefusal } from "./policy.ts";
import type { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";

/** Why T3 may not create a worktree now, or undefined when it may. */
export class WorktreeCreationRefusal extends Context.Reference<Effect.Effect<string | undefined>>(
  "t3/fork/agentWorktrees/WorktreeCreationRefusal",
  { defaultValue: () => Effect.undefined },
) {}

export const layer = Layer.succeed(WorktreeCreationRefusal, Effect.succeed(worktreeRefusal));

export const guardWorktreeCreation = (driver: GitVcsDriver["Service"]) =>
  WorktreeCreationRefusal.pipe(
    Effect.map((refusal): GitVcsDriver["Service"] => {
      const guard = <T>(
        operation: string,
        command: string,
        cwd: string,
        run: () => Effect.Effect<T, GitCommandError>,
      ) =>
        refusal.pipe(
          Effect.flatMap((detail) =>
            detail === undefined
              ? run()
              : Effect.fail(
                  new GitCommandError({
                    operation: `GitVcsDriver.${operation}`,
                    command,
                    cwd,
                    detail,
                  }),
                ),
          ),
        );
      return {
        ...driver,
        createWorktree: (input, options) =>
          guard("createWorktree", "git worktree add", input.cwd, () =>
            driver.createWorktree(input, options),
          ),
        removeWorktree: (input) =>
          guard("removeWorktree", "git worktree remove", input.cwd, () =>
            driver.removeWorktree(input),
          ),
        pruneWorktrees: (input) =>
          guard("pruneWorktrees", "git worktree prune", input.cwd, () =>
            driver.pruneWorktrees(input),
          ),
      };
    }),
  );

/** Fails a thread import, which always makes a worktree, while worktree creation is refused. */
export const worktreeImportAllowed = WorktreeCreationRefusal.pipe(
  Effect.map((refusal) =>
    refusal.pipe(
      Effect.flatMap((message) =>
        message === undefined
          ? Effect.void
          : Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message })),
      ),
    ),
  ),
);
