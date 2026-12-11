import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../test/render";
import { newWorktreeTestRegistry, TestRegistry } from "../fork/newWorktrees.test-support";
import { BranchToolbarEnvModeSelector } from "./BranchToolbarEnvModeSelector";

it.each([false, undefined, true])(
  "offers new worktrees only when allowed (%s)",
  async (agentWorktrees) => {
    const environment = { environmentId: EnvironmentId.make("toolbar-workspace") };
    const registry = newWorktreeTestRegistry(environment.environmentId, agentWorktrees);
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <TestRegistry registry={registry}>
        <BranchToolbarEnvModeSelector
          {...environment}
          envLocked={false}
          effectiveEnvMode={agentWorktrees === false ? "local" : "worktree"}
          activeWorktreePath={null}
          previousWorktreeLabel="Previous worktree"
          onUsePreviousWorktree={() => {}}
          onEnvModeChange={() => {}}
        />
      </TestRegistry>,
    );
    const workspace = screen.getByRole("combobox", { name: "Workspace" });
    await expect
      .element(workspace)
      .toHaveTextContent(agentWorktrees === false ? "Current checkout" : "New worktree");
    await workspace.click();
    await expect.element(page.getByRole("option", { name: "Current checkout" })).toBeVisible();
    const worktree = page.getByRole("option", { name: "New worktree" });
    if (agentWorktrees === false) await expect.element(worktree).not.toBeInTheDocument();
    else await expect.element(worktree).toBeVisible();
    await expect.element(page.getByRole("option", { name: /previous worktree/i })).toBeVisible();
  },
);
