import * as Effect from "effect/Effect";
import { ForkRefusal, type ForkHooks } from "../ForkHooks.ts";

export const worktreeRefusal =
  "T3 worktrees are off here. Use the project root or shared isolation and claim an isolated checkout with git-repo.";

export const agentWorkspace: ForkHooks["Service"]["agentWorkspace"] = ({ request, profile }) => {
  if (request === "default") return Effect.succeed("root");
  const prefix =
    profile === undefined
      ? ""
      : `Delegation profile '${profile}' has checkout set to worktree. Change the profile checkout to shared. `;
  return Effect.fail(new ForkRefusal({ message: prefix + worktreeRefusal }));
};
