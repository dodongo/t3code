import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../test/render";
import { newWorktreeTestRegistry, TestRegistry } from "../fork/newWorktrees.test-support";
import { PullRequestThreadDialog } from "./PullRequestThreadDialog";

it.each([false, undefined, true])(
  "offers PR worktree checkout only when allowed (%s)",
  async (agentWorktrees) => {
    const environmentId = EnvironmentId.make("pr-thread-dialog");
    const registry = newWorktreeTestRegistry(environmentId, agentWorktrees);
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using _screen = await render(
      <TestRegistry registry={registry}>
        <PullRequestThreadDialog
          open
          environmentId={environmentId}
          threadId={ThreadId.make("pr-thread-dialog")}
          cwd={null}
          initialReference={null}
          onOpenChange={() => {}}
          onPrepared={() => {}}
        />
      </TestRegistry>,
    );
    await expect.element(page.getByRole("button", { name: "Local", exact: true })).toBeVisible();
    const worktree = page.getByRole("button", { name: "Worktree", exact: true });
    if (agentWorktrees === false) await expect.element(worktree).not.toBeInTheDocument();
    else await expect.element(worktree).toBeVisible();
  },
);
