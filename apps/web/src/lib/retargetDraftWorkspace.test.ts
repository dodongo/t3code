import { describe, expect, it } from "vite-plus/test";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";

describe("retargetDraftWorkspace", () => {
  it("moves an unbound draft to local", async () => {
    const workspace = await retargetDraftWorkspace({ worktreePath: null });
    expect(workspace).toEqual({ envMode: "local", startFromOrigin: false });
  });

  it("keeps a draft's existing worktree where T3 worktrees are off", async () => {
    const workspace = await retargetDraftWorkspace({ worktreePath: "/work/existing" });
    expect(workspace).toEqual({});
  });
});
