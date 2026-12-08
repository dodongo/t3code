import * as Effect from "effect/Effect";
import type { ServerSettingsService } from "../../serverSettings.ts";
import { ForkRefusal, type ForkHooks } from "../ForkHooks.ts";

export const makeAgentWorkspace =
  (
    getSettings: ServerSettingsService["Service"]["getSettings"],
  ): ForkHooks["Service"]["agentWorkspace"] =>
  ({ request, profile }) =>
    getSettings.pipe(
      Effect.mapError(
        () => new ForkRefusal({ message: "Unable to read the agent worktree setting." }),
      ),
      Effect.flatMap(({ delegation }) => {
        if (delegation.agentWorktrees !== false) return Effect.succeed("worktree" as const);
        if (request === "default") return Effect.succeed("root" as const);
        const prefix =
          profile === undefined
            ? ""
            : `Delegation profile '${profile}' has checkout set to worktree. Change the profile checkout to shared. `;
        return Effect.fail(
          new ForkRefusal({
            message: `${prefix}T3 worktrees are off here. Claim one with the git-repo skill and use workspaceStrategy root or existing_worktree, or isolation shared.`,
          }),
        );
      }),
    );
