import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { newWorktreeTestRegistry, TestRegistry } from "../../fork/newWorktrees.test-support";
import { filesystemEnvironment } from "../../state/filesystem";
import { environmentSession } from "../../state/session";
import { ThreadRepositorySections } from "./ThreadRepositorySections";

it.each([false, undefined, true])(
  "does not offer to add task-folder worktrees (%s)",
  async (agentWorktrees) => {
    const environmentId = EnvironmentId.make("repository-sections");
    const projectId = ProjectId.make("repository-sections");
    const registry = newWorktreeTestRegistry(environmentId, agentWorktrees, [
      [
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success({
          authenticated: true,
          scopes: [AuthFilesystemReadScope, AuthOrchestrationOperateScope],
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: ["one-time-token"],
            sessionMethods: ["bearer-access-token"],
            sessionCookieName: "t3_session",
          },
        }),
      ],
      [filesystemEnvironment.addTaskFolderRepository.permissionAtom(environmentId), true],
    ]);
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <TestRegistry registry={registry}>
        <ThreadRepositorySections
          environmentId={environmentId}
          projectId={projectId}
          threadId={ThreadId.make("repository-sections")}
          isServerThread
          threadCwd="/task/project"
          taskFolder={{
            root: "/task",
            projectId,
            projectRoot: "/source/project",
            anchor: "/source",
            projectPath: "/task/project",
            projectIsWorktree: false,
            repositories: [],
          }}
          reachesTracked
          onTaskFolderChange={() => {}}
          explainsEmpty
          showActions={false}
        />
      </TestRegistry>,
    );
    await expect
      .element(screen.getByText("This thread has no repository worktrees yet."))
      .toBeVisible();
    const add = screen.getByRole("button", { name: "Other repositories..." });
    await expect.element(add).not.toBeInTheDocument();
  },
);
