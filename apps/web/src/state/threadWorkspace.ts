import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type ThreadGroup,
  type ThreadWorkspaceDestination,
} from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { Atom } from "effect/reactivity";

import {
  dispatchCommandPalette,
  isCommandPaletteMounted,
  useCommandPaletteStore,
} from "../commandPaletteStore";
import { registerThreadOverlay } from "../components/chat/threadOverlayRetention";
import { environmentCatalog } from "../connection/catalog";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectEnvironment } from "./projects";
import { serverEnvironment } from "./server";

export const canMoveThreadWorkspaceAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
        .threadWorkspaceMoves === true &&
      get(projectEnvironment.moveThreadWorkspace.permissionAtom(environmentId)),
  ),
);

export const canMoveGroupWorkspaceAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const target = get(environmentCatalog.catalogValueAtom).entries.get(environmentId)?.target;
    return (
      target !== undefined &&
      (target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target)) &&
      get(canMoveThreadWorkspaceAtom(environmentId))
    );
  }),
);

export const readOlderSettledPage = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:thread-group:older-members",
  tag: ORCHESTRATION_V2_WS_METHODS.getOlderSettledThreads,
});

interface SingleThreadWorkspaceDialogRequest {
  readonly id: number;
  readonly thread: ScopedThreadRef;
  readonly mode: "project" | "scratch";
  /** Preselected destination, set when the thread was dropped on a project folder. */
  readonly projectId?: ProjectId;
}

export type ThreadWorkspaceDialogRequest =
  | SingleThreadWorkspaceDialogRequest
  | {
      readonly id: number;
      readonly mode: "group";
      readonly environmentId: EnvironmentId;
      readonly group: ThreadGroup;
    };

export const threadWorkspaceDialogAtom = Atom.make<ThreadWorkspaceDialogRequest | null>(null).pipe(
  Atom.keepAlive,
);

registerThreadOverlay((shown) => {
  const current = appAtomRegistry.get(threadWorkspaceDialogAtom);
  if (current !== null && current.mode !== "group" && !shown(scopedThreadKey(current.thread))) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
  const palette = useCommandPaletteStore.getState();
  if (
    palette.open &&
    palette.openIntent?.kind === "change-workspace-folder" &&
    !shown(scopedThreadKey(palette.openIntent.target.thread))
  ) {
    dispatchCommandPalette({ _tag: "SetOpen", open: false });
  }
});

let nextRequestId = 0;

export function openGroupWorkspaceDialog(environmentId: EnvironmentId, group: ThreadGroup) {
  if (!appAtomRegistry.get(canMoveGroupWorkspaceAtom(environmentId))) return;
  appAtomRegistry.set(threadWorkspaceDialogAtom, {
    id: ++nextRequestId,
    mode: "group",
    environmentId,
    group,
  });
}

export function openThreadWorkspaceDialog(
  thread: ScopedThreadRef,
  mode: ThreadWorkspaceDestination["type"],
  projectId?: ProjectId,
) {
  if (mode === "directory" || mode === "project-directory") {
    if (isCommandPaletteMounted()) {
      dispatchCommandPalette({ _tag: "OpenWorkspaceFolder", target: { thread, mode } });
    }
    return;
  }
  appAtomRegistry.set(threadWorkspaceDialogAtom, {
    id: ++nextRequestId,
    thread,
    mode,
    ...(projectId !== undefined ? { projectId } : {}),
  });
}

/** Closes the dialog only while it still shows `request`, so a late move result spares a newer one. */
export function closeThreadWorkspaceDialog(request: ThreadWorkspaceDialogRequest) {
  if (appAtomRegistry.get(threadWorkspaceDialogAtom) === request) {
    appAtomRegistry.set(threadWorkspaceDialogAtom, null);
  }
}

export function readCanMoveThreadWorkspace(environmentId: EnvironmentId) {
  return appAtomRegistry.get(canMoveThreadWorkspaceAtom(environmentId));
}

/** The limits "Move to project" in the thread menu and a drop on a project folder share. */
export function canMoveThreadWorkspace(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "lineage" | "handoff">,
) {
  return (
    thread.lineage.relationshipToParent !== "subagent" &&
    threadCanStartHandoff(thread.handoff) &&
    readCanMoveThreadWorkspace(thread.environmentId)
  );
}
