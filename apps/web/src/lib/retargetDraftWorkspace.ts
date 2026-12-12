import type { DraftSessionState } from "../composerDraftStore";

export function retargetDraftWorkspace(
  draft: Pick<DraftSessionState, "worktreePath">,
): Promise<Partial<Pick<DraftSessionState, "envMode" | "startFromOrigin">>> {
  return Promise.resolve(
    draft.worktreePath === null ? { envMode: "local", startFromOrigin: false } : {},
  );
}
