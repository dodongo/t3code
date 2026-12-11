import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { retargetDraftWorkspace } from "./retargetDraftWorkspace";

vi.mock("../state/environments", () => ({
  readEnvironment: () => ({
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        delegation: { ...DEFAULT_SERVER_SETTINGS.delegation, agentWorktrees: false },
      },
    },
  }),
}));

const projectRef = scopeProjectRef(EnvironmentId.make("environment-off"), ProjectId.make("p"));

describe("retargetDraftWorkspace", () => {
  it("moves an explicit worktree choice to local where T3 worktrees are off", async () => {
    const workspace = await retargetDraftWorkspace(
      { workspaceExplicit: true, worktreePath: null },
      projectRef,
      new AbortController().signal,
    );
    expect(workspace).toEqual({ envMode: "local", startFromOrigin: false });
  });

  it("keeps a draft's existing worktree where T3 worktrees are off", async () => {
    const workspace = await retargetDraftWorkspace(
      { workspaceExplicit: true, worktreePath: "/work/existing" },
      projectRef,
      new AbortController().signal,
    );
    expect(workspace).toEqual({});
  });
});
