import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { foldSearchText } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import { useMessages, T, useGT } from "gt-react";
import { FolderXIcon } from "lucide-react";
import { useState } from "react";

import { SearchIcon } from "lucide-react";
import { textDirection } from "~/textDirection";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProjects } from "../../state/entities";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import {
  isWorkspaceProject,
  moveThreadGroup,
  readThreadGroup,
} from "../../state/threadGroupWorkspace";
import type { ThreadWorkspaceDialogRequest } from "../../state/threadWorkspace";
import { ProjectFavicon } from "../ProjectFavicon";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Radio, RadioGroup } from "../ui/radio-group";
import {
  canMoveGroupWorkspaceAtom,
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  readOlderSettledPage,
  threadWorkspaceDialogAtom,
} from "../../state/threadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { ThreadProjectPicker } from "./ThreadProjectPicker";

export function MissingWorkspaceWarning({
  thread,
  path,
  changeProject,
  canMove,
  canLeaveProject,
  checking,
  onCheck,
}: {
  readonly thread: ScopedThreadRef;
  readonly path: string;
  readonly changeProject: boolean;
  readonly canMove: boolean;
  readonly canLeaveProject: boolean;
  readonly checking: boolean;
  readonly onCheck: () => void;
}) {
  const gt = useGT();
  return (
    <div className="chat-content-lane py-3">
      <Alert variant="warning" size="compact" controlAlignment="first-line">
        <FolderXIcon />
        <AlertTitle>
          <T>Workspace folder missing</T>
        </AlertTitle>
        <AlertDescription>
          <code className="break-all">{path}</code>
          <div className="flex flex-wrap gap-1.5">
            {canMove ? (
              <>
                <Button
                  size="xs"
                  onClick={() =>
                    openThreadWorkspaceDialog(
                      thread,
                      changeProject ? "project-directory" : "directory",
                    )
                  }
                >
                  {changeProject ? <T>Change project folder</T> : <T>Choose folder</T>}
                </Button>
                {canLeaveProject ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => openThreadWorkspaceDialog(thread, "scratch")}
                  >
                    <T>Continue without project</T>
                  </Button>
                ) : null}
              </>
            ) : null}
            <Button size="xs" variant="ghost" disabled={checking} onClick={onCheck}>
              {checking ? gt`Checking…` : gt`Check again`}
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  if (request === null) return null;
  const close = () => closeThreadWorkspaceDialog(request);
  return (
    // The key is on the window wrapper: a request that replaces another opens in its own window.
    <DialogWindow key={request.id} onWindowClosed={close}>
      {request.mode === "project" ? (
        <ThreadProjectPicker request={request} onClose={close} />
      ) : (
        <ThreadWorkspaceDialog request={request} onClose={close} />
      )}
    </DialogWindow>
  );
}

function ThreadWorkspaceDialog({
  request,
  onClose,
}: {
  readonly request: ThreadWorkspaceDialogRequest;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const { mode } = request;
  const thread = mode === "group" ? null : request.thread;
  const environmentId = mode === "group" ? request.environmentId : request.thread.environmentId;
  const gt = useGT();
  const [search, setSearch] = useState("");
  const query = foldSearchText(search.trim());
  const projects = useProjects().filter(
    (project) =>
      isWorkspaceProject(project, environmentId) &&
      (query === "" ||
        foldSearchText(project.title).includes(query) ||
        foldSearchText(project.workspaceRoot).includes(query)),
  );
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const readOlder = useAtomCommand(readOlderSettledPage, { reportFailure: false });
  const [selection, setSelection] = useState<ProjectId | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<
    ReadonlyArray<{ readonly id: string; readonly title: string; readonly reason: string }>
  >([]);
  const selectedProject = projects.find((project) => project.id === selection);
  const target =
    mode === "scratch"
      ? ({ type: "scratch" } as const)
      : selectedProject
        ? ({ type: "project", projectId: selectedProject.id } as const)
        : null;
  const searchLabel = gt`Search projects`;
  const close = onClose;
  const submit = async () => {
    if (!target || pending || failures.length > 0) return;
    setPending(true);
    setError(null);
    if (request.mode === "group" && target.type === "project") {
      const group = await readThreadGroup({
        environmentId,
        groupId: request.group.id,
        readShell: (id) => {
          const state = appAtomRegistry.get(environmentShell.stateValueAtom(id));
          const snapshot = state && Option.getOrNull(state.snapshot);
          return state?.status === "live" && snapshot
            ? {
                ...snapshot,
                generation: state.generation,
                removedAt: state.removedAt,
                olderSettledBefore: snapshot.olderSettled?.before,
              }
            : null;
        },
        readPage: async (id, before, limit) => {
          const page = await readOlder({
            environmentId: id,
            input: { before, limit, compactShell: true, compactIds: true },
          });
          return page._tag === "Success"
            ? page.value
            : (errorDisplayMessage(squashAtomCommandFailure(page), m) ??
                gt`Could not load all group members.`);
        },
      });
      if (group._tag !== "Ready") {
        setPending(false);
        setError(
          group._tag === "Error"
            ? group.message
            : gt`Wait for the thread list to reconnect, then try again.`,
        );
        return;
      }
      if (
        !appAtomRegistry.get(canMoveGroupWorkspaceAtom(environmentId)) ||
        !appAtomRegistry
          .get(environmentProjects.projectsAtom)
          .some(
            (project) =>
              project.id === target.projectId && isWorkspaceProject(project, environmentId),
          )
      ) {
        setPending(false);
        setError(gt`This destination is no longer available.`);
        return;
      }
      const result = await moveThreadGroup({
        groupId: request.group.id,
        projectId: target.projectId,
        threads: group.threads,
        move: async (member) => {
          const moved = await move({ environmentId, input: { threadId: member.id, target } });
          return moved._tag === "Success"
            ? null
            : (errorDisplayMessage(squashAtomCommandFailure(moved), m) ??
                gt`Could not confirm the workspace update.`);
        },
      });
      setPending(false);
      if (result._tag === "Unavailable") {
        const title = result.thread.title;
        setError(gt`No threads moved. ${{ title }} cannot move right now.`);
        return;
      }
      if (result.failures.length > 0) {
        const confirmed = result.moved;
        const unconfirmed = result.failures.length;
        setError(
          gt`Confirmed moves: ${{ confirmed }}. Moves with errors: ${{ unconfirmed }}. Check the threads before trying again.`,
        );
        setFailures(
          result.failures.map(({ thread: member, error }) => ({
            id: member.id,
            title: member.title,
            reason: error,
          })),
        );
        return;
      }
      toastManager.add({
        type: result.moved > 0 ? "success" : "info",
        title: result.moved > 0 ? gt`Group workspace updated` : gt`No group members need to move`,
      });
      close();
      return;
    }
    if (!thread) {
      setPending(false);
      return;
    }
    const result = await move({
      environmentId,
      input: { threadId: thread.threadId, target },
    });
    setPending(false);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not change the workspace.`,
      );
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Thread workspace updated`,
    });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogPopup showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            {mode === "group" ? <T>Move group to project</T> : <T>Continue without project</T>}
          </DialogTitle>
          <DialogDescription>
            {mode === "group" ? (
              <T>
                Moves this group's unarchived threads in this environment, across projects and
                shelves. Conversations and group membership stay intact. Files stay in place.
              </T>
            ) : (
              <T>This thread will continue in an empty folder. Its conversation stays here.</T>
            )}{" "}
            <T>Moving stops active work when needed.</T>
          </DialogDescription>
          {mode === "group" ? (
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden="true" />
              </InputGroupAddon>
              {/* Native search inputs clear on Escape even during IME composition. */}
              <InputGroupInput
                type="text"
                role="searchbox"
                enterKeyHint="search"
                aria-label={searchLabel}
                placeholder={searchLabel}
                value={search}
                onValueChange={setSearch}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || event.defaultPrevented) return;
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  const composing = event.nativeEvent.isComposing || event.keyCode === 229;
                  if (!composing && !search && !event.repeat) return;
                  event.stopPropagation();
                  if (composing) return;
                  event.preventDefault();
                  setSearch("");
                }}
                disabled={pending}
              />
            </InputGroup>
          ) : null}
        </DialogHeader>
        <DialogPanel>
          <form
            id="thread-workspace-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="space-y-4"
          >
            {mode === "group" && projects.length > 0 ? (
              <RadioGroup
                aria-label={gt`Destination project`}
                value={target ? selection : ""}
                onValueChange={(value) => setSelection(value as ProjectId)}
                disabled={pending}
              >
                {projects.map((project) => (
                  <label
                    key={project.id}
                    className="flex cursor-pointer items-center gap-3 rounded-lg border border-border p-3"
                  >
                    <Radio value={project.id} />
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 text-sm font-medium">
                        <ProjectFavicon project={project} className="size-4" defer />
                        <span dir={textDirection(project.title)}>{project.title}</span>
                      </span>
                      <span className="block break-all font-mono text-xs text-muted-foreground">
                        {project.workspaceRoot}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>
            ) : null}
            {mode === "group" && projects.length === 0 ? (
              <p role="status" className="text-sm text-muted-foreground">
                <T>No matching projects.</T>
              </p>
            ) : null}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {failures.length > 0 ? (
              <ul className="list-disc space-y-1 ps-5 text-sm text-destructive">
                {failures.map(({ id, title, reason }) => (
                  <li key={id}>
                    {title}: {reason}
                  </li>
                ))}
              </ul>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter className="shrink-0">
          <Button variant="outline" onClick={close} disabled={pending}>
            {failures.length > 0 ? <T>Close</T> : <T>Cancel</T>}
          </Button>
          {failures.length === 0 ? (
            <Button
              type="submit"
              form="thread-workspace-form"
              disabled={pending || target === null}
            >
              {pending ? (
                <T>Saving…</T>
              ) : mode === "group" ? (
                <T>Move group</T>
              ) : mode === "scratch" ? (
                <T>Continue</T>
              ) : (
                <T>Move thread</T>
              )}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
