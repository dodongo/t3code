import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { foldSearchText } from "@t3tools/shared/path";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { useMessages, T, useGT } from "gt-react";
import { FolderXIcon, MessageSquareDashedIcon, SearchIcon } from "lucide-react";
import { useRef, useState } from "react";
import { textDirection } from "~/textDirection";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useProject, useProjects } from "../../state/entities";
import { environmentProjects, projectEnvironment } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import {
  isWorkspaceProject,
  moveThreadGroup,
  readThreadGroup,
} from "../../state/threadGroupWorkspace";
import { environmentThreadShells } from "../../state/threads";
import {
  canMoveGroupWorkspaceAtom,
  closeThreadWorkspaceDialog,
  openThreadWorkspaceDialog,
  readOlderSettledPage,
  threadWorkspaceDialogAtom,
  type ThreadWorkspaceDialogRequest,
} from "../../state/threadWorkspace";
import { useAtomCommand } from "../../state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { ProjectFavicon } from "../ProjectFavicon";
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
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Radio, RadioGroup } from "../ui/radio-group";
import { toastManager } from "../ui/toast";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";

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
  return request === null ? null : (
    // The key is on the window wrapper: a request that replaces another opens in its own window.
    <DialogWindow key={request.id} onWindowClosed={() => closeThreadWorkspaceDialog(request)}>
      <ThreadWorkspaceDialog request={request} />
    </DialogWindow>
  );
}

const NO_THREAD_WORKSPACE_ATOM = Atom.make(null);

function ThreadWorkspaceDialog({ request }: { readonly request: ThreadWorkspaceDialogRequest }) {
  const m = useMessages();
  const { mode } = request;
  const thread = mode === "group" ? null : request.thread;
  const environmentId = mode === "group" ? request.environmentId : request.thread.environmentId;
  const gt = useGT();
  const shell = useAtomValue(
    thread ? environmentThreadShells.threadWorkspaceAtom(thread) : NO_THREAD_WORKSPACE_ATOM,
  );
  const current = useProject(shell ? scopeProjectRef(environmentId, shell.projectId) : null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const query = foldSearchText(search.trim());
  const projects = useProjects().filter(
    (project) =>
      isWorkspaceProject(project, environmentId) &&
      (project.id !== shell?.projectId || shell.worktreePath !== null) &&
      (query === "" ||
        foldSearchText(project.title).includes(query) ||
        foldSearchText(project.workspaceRoot).includes(query)),
  );
  const move = useAtomCommand(projectEnvironment.moveThreadWorkspace, { reportFailure: false });
  const readOlder = useAtomCommand(readOlderSettledPage, { reportFailure: false });
  const [selection, setSelection] = useState<ProjectId | "scratch" | null>(
    mode === "group" ? null : (request.projectId ?? null),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<
    ReadonlyArray<{ readonly id: string; readonly title: string; readonly reason: string }>
  >([]);
  const source = shell?.worktreePath ?? current?.workspaceRoot;
  const showScratch = mode !== "group" && query === "" && !current?.isScratch;
  const selectedProject = projects.find((project) => project.id === selection);
  const target =
    mode === "scratch" || (showScratch && selection === "scratch")
      ? ({ type: "scratch" } as const)
      : selectedProject
        ? ({ type: "project", projectId: selectedProject.id } as const)
        : null;
  const searchLabel = gt`Search projects`;
  const close = () => closeThreadWorkspaceDialog(request);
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
    close();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <DialogPopup
        className="max-h-[min(36rem,80dvh)]"
        initialFocus={(openType) =>
          openType === "touch" ? true : (searchInputRef.current ?? true)
        }
        showCloseButton={!pending}
      >
        <DialogHeader className="shrink-0">
          <DialogTitle>
            {mode === "group" ? (
              <T>Move group to project</T>
            ) : mode === "scratch" ? (
              <T>Continue without project</T>
            ) : (
              <T>Move thread to project</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {mode === "group" ? (
              <T>
                Moves this group's unarchived threads in this environment, across projects and
                shelves. Conversations and group membership stay intact. Files stay in place.
              </T>
            ) : mode === "scratch" ? (
              <T>This thread will continue in an empty folder. Its conversation stays here.</T>
            ) : (
              <T>The conversation stays with the thread. Files stay in their current folder.</T>
            )}{" "}
            <T>Moving stops active work when needed.</T>
          </DialogDescription>
          {mode !== "scratch" ? (
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon aria-hidden="true" />
              </InputGroupAddon>
              {/* Native search inputs clear on Escape even during IME composition. */}
              <InputGroupInput
                ref={searchInputRef}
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
            {mode === "project" && source ? (
              <div className="space-y-1 text-sm">
                <div className="font-medium">
                  <T>Current folder</T>
                </div>
                <code className="block break-all text-xs text-muted-foreground">{source}</code>
              </div>
            ) : null}
            {mode !== "scratch" && (projects.length > 0 || showScratch) ? (
              <RadioGroup
                aria-label={gt`Destination project`}
                value={target ? selection : ""}
                onValueChange={(value) => setSelection(value as ProjectId | "scratch")}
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
                {showScratch ? (
                  <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-border p-3">
                    <Radio value="scratch" />
                    <span className="flex items-center gap-1.5 text-sm font-medium">
                      <MessageSquareDashedIcon
                        aria-hidden="true"
                        className="size-4 shrink-0 text-icon-muted"
                      />
                      <T>No project</T>
                    </span>
                  </label>
                ) : null}
              </RadioGroup>
            ) : null}
            {mode !== "scratch" && projects.length === 0 && !showScratch ? (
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
