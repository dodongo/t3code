import { GitCommandError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerSettingsService } from "../../serverSettings.ts";
import type { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";

/** Why T3 may not create a worktree now, or undefined when it may. */
export class WorktreeCreationRefusal extends Context.Reference<Effect.Effect<string | undefined>>(
  "t3/fork/agentWorktrees/WorktreeCreationRefusal",
  { defaultValue: () => Effect.undefined },
) {}

export const layer = Layer.effect(
  WorktreeCreationRefusal,
  ServerSettingsService.pipe(
    Effect.map(({ getSettings }) =>
      getSettings.pipe(
        Effect.map(({ delegation }) =>
          delegation.agentWorktrees === false
            ? "T3 worktrees are off here (delegation.agentWorktrees). Use the project root or an existing worktree, and claim new worktrees with the git-repo skill."
            : undefined,
        ),
        Effect.orElseSucceed(() => "Unable to read the agent worktree setting."),
      ),
    ),
  ),
);

/** The driver with worktree creation refused while `WorktreeCreationRefusal` gives a reason. */
export const guardWorktreeCreation = <
  Driver extends Pick<GitVcsDriver["Service"], "createWorktree">,
>(
  driver: Driver,
) =>
  WorktreeCreationRefusal.pipe(
    Effect.map((refusal): Driver => ({
      ...driver,
      createWorktree: (input, options) =>
        refusal.pipe(
          Effect.flatMap((detail) =>
            detail === undefined
              ? driver.createWorktree(input, options)
              : Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.createWorktree",
                    command: "git worktree add",
                    cwd: input.cwd,
                    detail,
                  }),
                ),
          ),
        ),
    })),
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
