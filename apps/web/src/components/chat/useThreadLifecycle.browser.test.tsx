import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { RunId } from "@t3tools/contracts/baseSchemas";
import { NodeId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2PendingBackgroundTask,
} from "@t3tools/contracts/orchestrationV2";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { ThreadNow } from "./ThreadNow";

const state = vi.hoisted(() => ({
  childThreadInputs: [] as EnvironmentThreadShell[],
  switchRef: (async () => undefined) as (input: unknown) => Promise<unknown>,
  threadActions: {} as Record<string, unknown>,
}));

vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => (input: unknown) => state.switchRef(input)) as never,
}));

vi.mock(import("../../hooks/useThreadActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadActions: (() => state.threadActions) as never,
  useMarkThreadVisited: (() => () => undefined) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useChildThreadInputs: (() => state.childThreadInputs) as never,
}));

import { render } from "../../../test/render";
import { useThreadLifecycle } from "./useThreadLifecycle";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";

const environmentId = EnvironmentId.make("environment:test");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.childThreadInputs = [];
  state.switchRef = async () => undefined;
  state.threadActions = {};
}

function threadInput(threadId: string, branch: string) {
  const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
  const thread = { id: ref.threadId, environmentId, branch, worktreePath: null };
  return {
    routeThreadKey: scopedThreadKey(ref),
    activeThread: thread as never,
    activeThreadId: ref.threadId,
    activeThreadRef: ref,
    threadDetailRef: ref,
    activeThreadKey: scopedThreadKey(ref),
    localCheckoutBranchMismatch: { threadBranch: branch, currentBranch: "main" },
  };
}

type ThreadInput = ReturnType<typeof threadInput>;
type Shortcuts = ReturnType<typeof useThreadLifecycle>["shortcuts"];

it.each([
  { remote: true, approval: false, link: "Open question" },
  { remote: true, approval: true, link: "Open approval" },
])("opens the child in its environment ($remote, $link)", async ({ remote, approval, link }) => {
  setup();
  const parent = threadInput("parent", "main");
  const childEnvironmentId = remote ? EnvironmentId.make("remote") : environmentId;
  state.childThreadInputs = [
    {
      id: ThreadId.make("child"),
      environmentId: childEnvironmentId,
      title: "Child",
      hasPendingApprovals: approval,
      lineage: { sideChat: false },
    } as EnvironmentThreadShell,
  ];
  await using screen = await render(
    <RestoreBranchHarness
      thread={parent}
      currentRouteThreadKeyRef={{ current: parent.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
    />,
    { router: "/environment:test/parent" },
  );
  await screen.getByRole("button", { name: link, exact: true }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/${encodeURIComponent(childEnvironmentId)}/child`,
    ),
  );
});

const script = {
  taskId: "codemode-123",
  kind: "background_task",
  description: "Codemode",
  runId: RunId.make("run:script"),
  canStop: true,
} as const;

const review: OrchestrationV2Subagent = {
  id: NodeId.make("delegate"),
  threadId: ThreadId.make("parent"),
  runId: RunId.make("run:review"),
  parentNodeId: NodeId.make("root"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex-stack"),
  providerThreadId: null,
  childThreadId: ThreadId.make("child"),
  nativeTaskRef: null,
  prompt: "Review",
  title: null,
  model: null,
  status: "running",
  result: null,
  startedAt: null,
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
};

it("stops only the single visible subagent while the parent is working", async () => {
  setup();
  state.switchRef = vi.fn(async () => ({ _tag: "Success", value: undefined }));
  const parent = threadInput("parent", "main");
  await using screen = await render(
    <RestoreBranchHarness
      thread={parent}
      currentRouteThreadKeyRef={{ current: parent.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      script={null}
      liveBackgroundTasks={[
        {
          taskId: review.id,
          runId: RunId.make("run:review"),
          kind: "subagent",
          description: "Review",
          childThreadId: ThreadId.make("child"),
          detached: true,
        },
      ]}
      subagents={[review]}
    />,
  );
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const stop = screen.getByRole("button", { name: "Stop", exact: true });
  await expect.element(stop).toBeEnabled();
  await stop.click();
  expect(state.switchRef).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: {
      threadId: parent.activeThreadId,
      kind: "subagent",
      taskId: review.id,
      runId: review.runId,
    },
  });
  await expect.element(screen.getByRole("button", { name: "Stopping..." })).toBeDisabled();
});

it("stops a live delegated child and a script separately and still opens the child", async () => {
  setup();
  state.switchRef = vi.fn(async () => ({ _tag: "Success", value: undefined }));
  const parent = threadInput("parent", "main");
  const childThreadId = ThreadId.make("child");
  const liveBackgroundTasks = [
    {
      taskId: review.id,
      runId: RunId.make("run:review"),
      kind: "subagent",
      description: "Review",
      childThreadId,
      detached: true,
    },
  ] as const;
  const routeRef = { current: parent.routeThreadKey };
  await using screen = await render(
    <RestoreBranchHarness
      thread={parent}
      currentRouteThreadKeyRef={routeRef}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      liveBackgroundTasks={liveBackgroundTasks}
      subagents={[review]}
    />,
    { router: "/environment:test/parent" },
  );
  const stop = { name: "Stop", exact: true };
  await expect.element(page.getByRole("button", stop)).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  const commands = details.getByRole("region", { name: "Tasks" });
  await expect.element(commands.getByText("Codemode", { exact: true })).toBeVisible();
  const subagents = details.getByRole("region", { name: "Subagents" });
  await subagents.getByRole("button", stop).click();
  await expect.element(subagents.getByRole("button", { name: "Stopping..." })).toBeDisabled();
  await commands.getByRole("button", stop).click();
  expect(state.switchRef).toHaveBeenNthCalledWith(1, {
    environmentId,
    input: {
      threadId: parent.activeThreadId,
      kind: "subagent",
      taskId: review.id,
      runId: review.runId,
    },
  });
  expect(state.switchRef).toHaveBeenNthCalledWith(2, {
    environmentId,
    input: {
      threadId: parent.activeThreadId,
      kind: script.kind,
      taskId: script.taskId,
      runId: script.runId,
    },
  });
  await subagents.getByRole("button", { name: /Review/ }).click();
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        scopeThreadRef(environmentId, parent.activeThreadId),
      ),
    ).toMatchObject({ isOpen: true, surfaces: [{ kind: "thread", threadId: childThreadId }] }),
  );
  expect(screen.router?.state.location.pathname).toBe("/environment:test/parent");
  expect(state.switchRef).toHaveBeenCalledTimes(2);
});

it.each(["old server", "old worker", "read only", "missing owner"])(
  "never offers a thread interrupt in place of a task Stop: %s",
  async (scenario) => {
    setup();
    state.switchRef = vi.fn();
    const thread = threadInput("parent", "main");
    await using screen = await render(
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        supportsBackgroundTaskStop={scenario !== "old server"}
        canOperateThread={scenario !== "read only"}
        script={
          scenario === "old worker"
            ? { ...script, canStop: undefined }
            : scenario === "missing owner"
              ? { ...script, runId: undefined }
              : script
        }
      />,
    );
    await expect
      .element(screen.getByRole("button", { name: "Stop", exact: true }))
      .not.toBeInTheDocument();
    if (scenario !== "read only") {
      await expect.element(screen.getByText("Can’t stop separately")).toBeVisible();
    }
    expect(state.switchRef).not.toHaveBeenCalled();
  },
);

it("resolves a native task to its owner and never substitutes another run, ambiguous or weak reference", async () => {
  setup();
  state.switchRef = vi.fn(async () => ({ _tag: "Success", value: undefined }));
  const thread = threadInput("parent", "main");
  const driver = ProviderDriverKind.make("claudeAgent");
  const nativeTaskRef = { driver, nativeId: "native-126", strength: "strong" } as const;
  const agent = {
    ...review,
    driver,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    origin: "provider_native",
    nativeTaskRef,
    childThreadId: null,
  } as const;
  const task = {
    taskId: nativeTaskRef.nativeId,
    kind: "subagent",
    runId: RunId.make("run:review"),
    description: "Native review",
  } as const;
  const view = (subagents: ReadonlyArray<OrchestrationV2Subagent>) => (
    <RestoreBranchHarness
      thread={thread}
      currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      script={task}
      subagents={subagents}
    />
  );
  await using screen = await render(view([{ ...agent, runId: RunId.make("old-run") }]));
  const stop = screen.getByRole("button", { name: "Stop", exact: true });
  await expect.element(stop).not.toBeInTheDocument();
  await screen.rerender(view([agent, { ...agent, id: NodeId.make("another-owner") }]));
  await expect.element(stop).not.toBeInTheDocument();
  await screen.rerender(
    view([{ ...agent, nativeTaskRef: { ...nativeTaskRef, strength: "weak" } }]),
  );
  await expect.element(stop).not.toBeInTheDocument();
  await screen.rerender(view([agent]));
  await stop.click();
  expect(state.switchRef).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { threadId: agent.threadId, kind: "subagent", taskId: agent.id, runId: task.runId },
  });
});

it("keeps accepted stops scoped to one run and re-enables a rejected stop", async () => {
  setup();
  const fail = { _tag: "Failure", cause: Cause.fail(new Error("Stop unconfirmed")) };
  state.switchRef = vi
    .fn()
    .mockResolvedValueOnce({ _tag: "Success", value: undefined })
    .mockResolvedValue(fail);
  const thread = threadInput("parent", "main");
  const setThreadError = vi.fn();
  const view = (runId: RunId) => (
    <RestoreBranchHarness
      thread={thread}
      currentRouteThreadKeyRef={{ current: thread.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      setThreadError={setThreadError}
      script={{ ...script, runId }}
    />
  );
  await using screen = await render(view(script.runId));
  const stop = screen.getByRole("button", { name: "Stop", exact: true });
  await stop.click();
  await expect.element(screen.getByRole("button", { name: "Stopping..." })).toBeDisabled();
  await screen.rerender(view(RunId.make("other-run")));
  await stop.click();
  await expect.element(stop).toBeEnabled();
  expect(setThreadError).toHaveBeenCalledWith(thread.activeThreadId, "Stop unconfirmed");
  expect(state.switchRef).toHaveBeenCalledTimes(2);
});

function RestoreBranchHarness(props: {
  readonly thread: ThreadInput;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly refreshGitStatus: () => void;
  readonly focusComposer: () => void;
  readonly shell?: EnvironmentThreadShell;
  readonly liveBackgroundTasks?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly supportsBackgroundTaskStop?: boolean;
  readonly canOperateThread?: boolean;
  readonly script?: OrchestrationV2PendingBackgroundTask | null;
  readonly onShortcuts?: (shortcuts: Shortcuts) => void;
  readonly resetLocalDispatch?: () => void;
  readonly setThreadError?: (threadId: ThreadId | null, error: string | null) => void;
}) {
  const pendingBackgroundTasks = props.script === null ? [] : [props.script ?? script];
  const lifecycle = useThreadLifecycle({
    ...props.thread,
    environmentId,
    currentRouteThreadKeyRef: props.currentRouteThreadKeyRef,
    canOperateThread: props.canOperateThread ?? true,
    clientSettingsHydrated: true,
    activeThreadShell: props.shell ?? null,
    threadDriver: null,
    limitRecoveryHoldsSnooze: false,
    activeLatestRun: null as never,
    activeProjectCwd: "/repo",
    serverConfig: {
      environment: {
        capabilities: { backgroundTaskStop: props.supportsBackgroundTaskStop ?? true },
      },
    } as never,
    runtimeMode: "full-access" as never,
    isWorking: props.liveBackgroundTasks !== undefined,
    subagents: props.subagents ?? [],
    pendingBackgroundTasks,
    visibleBackgroundTasks: [...pendingBackgroundTasks, ...(props.liveBackgroundTasks ?? [])],
    turnItems: [],
    activePendingApproval: null as never,
    activePendingUserInput: null as never,
    gitStatusQuery: { refresh: props.refreshGitStatus },
    composerRef: {
      current: {
        focusAtEnd: props.focusComposer,
        getSendContext: () => ({ providerAvailable: true, selectedModelSelection: null }),
      },
    } as never,
    composerDraftTarget: { kind: "thread", ref: props.thread.activeThreadRef } as never,
    sendInFlightRef: { current: false },
    setOptimisticUserMessages: () => undefined,
    setThreadError: props.setThreadError ?? (() => undefined),
    clearUsageLimitsFor: () => undefined,
    beginLocalDispatch: () => undefined,
    resetLocalDispatch: props.resetLocalDispatch ?? (() => undefined),
    scrollToEnd: () => undefined,
    persistThreadSettingsForNextTurn: async () => ({ _tag: "Success", value: undefined }) as never,
  });
  props.onShortcuts?.(lifecycle.shortcuts);
  return (
    <>
      {lifecycle.childInputNow?.description}
      {lifecycle.childInputNow?.actions}
      <ThreadNow attention={null} goal={null} work={lifecycle.workNow} />
      <button
        type="button"
        disabled={lifecycle.isRestoringThreadBranch}
        onClick={lifecycle.handleSwitchCheckoutToThreadStable}
      >
        {lifecycle.isRestoringThreadBranch ? "Restoring..." : "Restore branch"}
      </button>
      <button
        type="button"
        onClick={() => void lifecycle.sendStandaloneCommand("/goal clear", "Failed")}
      >
        Clear goal
      </button>
    </>
  );
}

it.each(["a", "b", "navigation"] as const)(
  "isolates restore completion and queued focus for %s",
  async (scenario) => {
    const first = scenario === "b" ? "b" : "a";
    setup();
    const completions: Array<(result: unknown) => void> = [];
    const switchRef = vi.fn(() => new Promise<unknown>((resolve) => completions.push(resolve)));
    state.switchRef = switchRef;
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const refreshGitStatus = vi.fn();
    const focusComposer = vi.fn();
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={refreshGitStatus}
        focusComposer={focusComposer}
      />
    );
    await using screen = await render(harness(threadA));
    const focusFrames: FrameRequestCallback[] = [];
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      focusFrames.push(callback);
      return 0;
    });

    await page.getByRole("button", { name: "Restore branch" }).click();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();

    // ChatView stays mounted across server threads, so the hook sees thread B in place.
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    await page.getByRole("button", { name: "Restore branch" }).click();
    expect(switchRef).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: { cwd: "/repo", refName: "feature-b" } }),
    );

    // Back on thread A, its own restore is still pending, so it can't start a second one.
    currentRouteThreadKeyRef.current = threadA.routeThreadKey;
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));

    const completed = first === "a" ? threadA : threadB;
    const pending = first === "a" ? threadB : threadA;
    currentRouteThreadKeyRef.current = pending.routeThreadKey;
    await screen.rerender(harness(pending));
    completions[first === "a" ? 0 : 1]!({
      _tag: "Success",
      value: { refName: completed.localCheckoutBranchMismatch.threadBranch },
    });
    await vi.waitFor(() => expect(refreshGitStatus).toHaveBeenCalledOnce());
    expect(focusComposer).not.toHaveBeenCalled();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    expect(switchRef).toHaveBeenCalledTimes(2);

    completions[first === "a" ? 1 : 0]!({
      _tag: "Success",
      value: { refName: pending.localCheckoutBranchMismatch.threadBranch },
    });
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    expect(refreshGitStatus).toHaveBeenCalledTimes(2);
    expect(focusComposer).not.toHaveBeenCalled();
    expect(focusFrames).toHaveLength(1);
    if (scenario === "navigation") {
      currentRouteThreadKeyRef.current = completed.routeThreadKey;
      await screen.rerender(harness(completed));
    }
    focusFrames[0]!(0);
    expect(focusComposer).toHaveBeenCalledTimes(scenario === "navigation" ? 0 : 1);
  },
);

it.each(["Success", "Failure"] as const)(
  "keeps background stop requests per thread after %s",
  async (outcome) => {
    setup();
    const completions: Array<(result: unknown) => void> = [];
    state.switchRef = vi.fn(() => new Promise((resolve) => completions.push(resolve)));
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    await screen.rerender(harness(threadB));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    completions[0]!(
      outcome === "Success"
        ? { _tag: "Success", value: undefined }
        : { _tag: "Failure", cause: Cause.fail(new Error("stop failed")) },
    );
    if (outcome === "Success") {
      await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    } else {
      await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    }
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    expect(state.switchRef).toHaveBeenCalledTimes(2);
    completions[1]!({ _tag: "Success", value: undefined });
  },
);

it.each([{ switchThread: false, resets: 1 }])(
  "a failed goal command resets the local send only on its own thread (switch: $switchThread)",
  async ({ switchThread, resets }) => {
    setup();
    const completions: Array<(result: unknown) => void> = [];
    state.switchRef = vi.fn(() => new Promise((resolve) => completions.push(resolve)));
    const resetLocalDispatch = vi.fn();
    const setThreadError = vi.fn();
    const threadA = threadInput("thread:a", "main");
    const threadB = threadInput("thread:b", "main");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
        resetLocalDispatch={resetLocalDispatch}
        setThreadError={setThreadError}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Clear goal" }).click();
    await vi.waitFor(() => expect(completions).toHaveLength(1));
    if (switchThread) {
      // ChatView stays mounted, so thread B's own send shares this local dispatch state.
      currentRouteThreadKeyRef.current = threadB.routeThreadKey;
      await screen.rerender(harness(threadB));
    }
    completions[0]!({ _tag: "Failure", cause: Cause.fail(new Error("clear failed")) });
    await vi.waitFor(() =>
      expect(setThreadError).toHaveBeenLastCalledWith(threadA.activeThreadId, "clear failed"),
    );
    expect(resetLocalDispatch).toHaveBeenCalledTimes(resets);
  },
);
