import "~/index.css";
import { EnvironmentId, NodeId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RunId } from "@t3tools/contracts/baseSchemas";
import { codemodeOriginId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import type {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2GetTurnItemResult,
} from "@t3tools/contracts/orchestrationV2";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
vi.mock(import("./CommandOutputPanel"), () => ({
  useCommandOutputStreaming: () => true,
  CommandOutputPanel: () => <div>Command output stream</div>,
}));
const commandOutput = (text: string) =>
  Atom.make(
    AsyncResult.success<CommandOutputView, never>({
      output: { ...EMPTY_TERMINAL_OUTPUT, text },
      running: true,
    }),
  );
const readTurnItem = vi.fn((_args: unknown) =>
  Atom.make(AsyncResult.success<OrchestrationV2GetTurnItemResult, never>({ item: null })),
);
let commandOutputAtom = commandOutput("");
vi.mock(import("../../state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      turnItem: (args) => readTurnItem(args),
      v2: { ...actual.orchestrationEnvironment.v2, commandOutput: () => commandOutputAtom },
    },
  };
});

import { render } from "../../../test/render";
import { backgroundWorkNowItems } from "./ThreadActivityBanners";
import { ThreadNow } from "./ThreadNow";

it("offers to open a subagent running in a linked environment", async () => {
  const environmentId = EnvironmentId.make("mac-behind");
  const now = Date.parse("2026-11-09T01:00:15Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  recordServerClock(environmentId, {
    serverTimeMs: Date.parse("2026-11-09T00:00:15Z"),
    requestedAtMs: now,
    receivedAtMs: now,
  });
  const remoteItemId = TurnItemId.make("subagent-item-1");
  const runId = RunId.make("current-run");
  const remoteItem = {
    id: remoteItemId,
    threadId: ThreadId.make("parent"),
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: "Implement Anzen",
    startedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    type: "subagent",
    subagentId: NodeId.make("subagent-1"),
    origin: "app_owned",
    driver: ProviderDriverKind.make("remote"),
    providerInstanceId: ProviderInstanceId.make("remote"),
    childThreadId: null,
    remoteChild: {
      environmentId: EnvironmentId.make("boat"),
      threadId: ThreadId.make("remote-child"),
      label: "Boat",
    },
    prompt: "",
    result: null,
  } as const;
  await using screen = await render(
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId,
          threadId: ThreadId.make("parent"),
          locale: undefined,
          tasks: [
            {
              taskId: "subagent-1",
              runId,
              kind: "subagent",
              description: "Implement Anzen",
            },
          ],
          turnItems: [
            remoteItem,
            {
              ...remoteItem,
              id: TurnItemId.make("previous-item"),
              runId: RunId.make("previous-run"),
              startedAt: DateTime.makeUnsafe("2026-11-08T23:58:00Z"),
            },
          ],
          renderTaskAction: () => null,
          onOpenThread: () => undefined,
        }).background
      }
    />,
  );
  await expect.element(page.getByText("15s", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByRole("heading", { name: "Subagents" })).toBeVisible();
  const agent = details.getByRole("button", { name: "Open subagent: Implement Anzen" });
  await expect.element(agent.getByText("Running")).toBeVisible();
  await expect.element(agent.getByText("15s", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Hide", exact: true }).click();
  await expect.element(details).not.toBeInTheDocument();
});

it("offers Details for a task the line already shows only when the line is cut off", async () => {
  const view = (width: number) => (
    <div style={{ width }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make("thread"),
            locale: undefined,
            tasks: [
              {
                taskId: "shell-task",
                itemId: TurnItemId.make("shell-item"),
                kind: "command",
                description: "sleep 600 && echo done",
                command: "sleep 600 && echo done",
                awaited: true,
              },
            ],
            // A running command whose output can stream, as OpenCode reports a background shell.
            turnItems: [
              {
                id: TurnItemId.make("shell-item"),
                threadId: ThreadId.make("thread"),
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "running",
                title: null,
                startedAt: null,
                completedAt: null,
                updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
                type: "command_execution",
                input: "sleep 600 && echo done",
              },
            ],
            renderTaskAction: () => null,
            onOpenThread: () => undefined,
          }).background
        }
      />
    </div>
  );
  await using screen = await render(view(600));
  await expect.element(page.getByText("Waiting · sleep 600 && echo done")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stop", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Details", exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(view(160));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  await expect.element(details.getByText("sleep 600 && echo done")).toBeVisible();
  await screen.getByRole("button", { name: "Hide", exact: true }).click();

  // Once the command prints, Details shows its output even when the line fits.
  commandOutputAtom = commandOutput("ready\n");
  await screen.rerender(view(600));
  commandOutputAtom = commandOutput("");
  await screen.rerender(view(601));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(details.getByText("Waiting")).toBeVisible();
  await expect.element(details.getByText("Command output stream")).toBeVisible();
});

it("keeps the ticking timer out of the alert that says a task waits on you", async () => {
  await using _screen = await render(
    <ThreadNow
      work={null}
      goal={null}
      attention={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          locale: "en",
          renderTaskAction: () => null,
          tasks: [
            {
              taskId: "sign-in",
              itemId: TurnItemId.make("sign-in-item"),
              kind: "command",
              description: "Wait for sign-in",
              awaited: true,
              needsUserAction: true,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("sign-in-item"),
              threadId: ThreadId.make("thread"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "sign-in",
                strength: "strong",
              },
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "command_execution",
              input: "wait-for-sign-in",
            },
          ],
          onOpenThread: () => undefined,
        }).userAction
      }
    />,
  );
  await expect
    .element(page.getByRole("alert").getByText("Waiting on you", { exact: false }))
    .toBeVisible();
  const timer = page.getByText(/^\d.*[dhms]$/);
  await expect.element(timer).toBeVisible();
  // Every tick inside an alert is announced again.
  expect(timer.element().closest("[aria-live], [role]")?.getAttribute("role")).not.toBe("alert");
});

it("shows codemode elapsed time and places actions on the line or in grouped Details", async () => {
  const environmentId = EnvironmentId.make("codemode-ahead");
  const now = Date.parse("2026-11-08T23:00:15Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(now);
  recordServerClock(environmentId, {
    serverTimeMs: Date.parse("2026-11-09T00:00:15Z"),
    requestedAtMs: now,
    receivedAtMs: now,
  });
  const script = 'const r = await tools.bash({ command: "git status" });\nreturn r.output;';
  const task = {
    taskId: "k9pai4iac",
    nativeItemId: "toolu_1",
    kind: "background_task" as const,
    startedAt: "2026-11-09T00:00:00Z",
    canStop: true as const,
    description: 'const r = await tools.bash({ command: "git status" }); return r.output;',
  };
  const child = {
    taskId: "child-task",
    kind: "subagent" as const,
    childThreadId: ThreadId.make("child"),
    description: "Review changes",
  };
  const onOpenThread = vi.fn();
  const onTaskAction = vi.fn();
  const renderTaskAction = vi.fn((pending: OrchestrationV2PendingBackgroundTask) => (
    <button type="button" onClick={() => onTaskAction(pending)}>
      {pending.kind === "subagent" ? "Cancel child" : "Cancel script"}
    </button>
  ));
  const view = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) => (
    <ThreadNow
      attention={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId,
          threadId: ThreadId.make("thread"),
          locale: undefined,
          tasks,
          renderTaskAction,
          turnItems: [
            {
              id: TurnItemId.make("codemode-1"),
              threadId: ThreadId.make("thread"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "toolu_1",
                strength: "strong",
              },
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Codemode",
              startedAt: DateTime.makeUnsafe("2026-11-08T23:58:00Z"),
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "dynamic_tool" as const,
              toolName: "mcp__codemode__codemode",
              input: { code: script },
              output: null,
            },
          ],
          onOpenThread,
        }).background
      }
    />
  );
  await using screen = await render(view([task]));
  await expect.element(page.getByText("15s", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Cancel script" })).toBeVisible();
  expect(renderTaskAction.mock.calls[0]?.[0]).toBe(task);
  await expect
    .element(
      page.getByText(
        'Running · const r = await tools.bash({ command: "git status" }); return r.output;',
      ),
    )
    .toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stop", exact: true }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const tasks = page
    .getByRole("region", { name: "Background work" })
    .getByRole("region", { name: "Tasks" });
  await expect.element(tasks.getByText("Codemode", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(tasks.element().textContent).toContain(script));
  await expect.element(tasks.getByText("15s", { exact: true })).toBeVisible();
  await expect
    .element(tasks.getByRole("button", { name: "Cancel script" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Hide", exact: true }).click();

  renderTaskAction.mockClear();
  await screen.rerender(view([task, child]));
  expect(renderTaskAction).not.toHaveBeenCalled();
  await expect
    .element(page.getByRole("button", { name: "Stop", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Cancel script" })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  const childLink = details.getByRole("button", { name: /Review changes/ });
  await childLink.click();
  expect(onOpenThread.mock.calls[0]?.[0]).toBe(child.childThreadId);
  await expect
    .element(childLink.getByRole("button", { name: "Cancel child" }))
    .not.toBeInTheDocument();
  await details.getByRole("button", { name: "Cancel child" }).click();
  await details.getByRole("button", { name: "Cancel script" }).click();
  expect(onTaskAction.mock.calls[0]?.[0]).toBe(child);
  expect(onTaskAction.mock.calls[1]?.[0]).toBe(task);
  expect(tasks.element().textContent).toContain(script);
});

it("opens exactly the script that returned the running task id", async () => {
  const id = codemodeOriginId("call-1");
  const runId = RunId.make("script-run");
  const threadId = ThreadId.make("thread");
  const first = {
    taskId: "codemode-7a84f201-487a-4bed-81cb-25df98d45c30",
    description: "Codemode script",
    kind: "background_task" as const,
    startedAt: "2026-11-09T00:00:00Z",
    canStop: true as const,
    runId,
  };
  const second = { ...first, taskId: "codemode-b36fe415-78a3-49f1-9d67-dfce99030317" };
  const script = `// @options: {"background":true}\nconst status = await tools.bash({\n  command: "git status"\n});\nreturn status.output + "${"end".repeat(30)}";`;
  const call = (taskId: string, code: string, ordinal: number) => ({
    id: TurnItemId.make(`call-${ordinal}`),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: "Codemode",
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    type: "dynamic_tool" as const,
    toolName: "codemode.codemode",
    input: { code },
    output: [{ type: "text", text: `Background task ${taskId}` }],
  });
  const stop = vi.fn();
  const view = (tasks: readonly OrchestrationV2PendingBackgroundTask[], folded = false) => (
    <div style={{ width: 380 }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("test"),
            threadId,
            locale: undefined,
            tasks,
            turnItems: folded
              ? []
              : [
                  {
                    ...call(first.taskId, script, 1),
                    title: `Codemode ${id}`,
                    output: { codemodeTaskId: first.taskId },
                    outputOmitted: true,
                    input: {
                      truncated: true,
                      summary: 'const status = await tools.bash({ command: "git status" });…',
                    },
                  },
                  call(second.taskId, "return build()", 2),
                  { ...call(first.taskId, "wrong run", 3), runId: RunId.make("other") },
                  { ...call(first.taskId, "wrong tool", 4), toolName: "other" },
                  call(`${first.taskId}-suffix`, "partial match", 5),
                  {
                    ...call(first.taskId, "not a handoff", 6),
                    output: { taskId: first.taskId },
                    outputOmitted: true,
                  },
                ],
            renderTaskAction: (task) => (
              <button type="button" onClick={() => stop(task)}>
                Stop
              </button>
            ),
            onOpenThread: () => undefined,
          }).background
        }
      />
    </div>
  );
  const detail = Atom.make(
    AsyncResult.success<OrchestrationV2GetTurnItemResult, never>({
      item: call(first.taskId, script, 1),
    }),
  );
  readTurnItem.mockReturnValue(detail);
  await using screen = await render(view([first]));
  expect(readTurnItem).not.toHaveBeenCalled();
  const preview = screen.getByRole("button", {
    name: new RegExp(`^Running · ${id} · const status = await tools\\.bash`, "u"),
  });
  await expect.element(preview).toBeVisible();
  expect(preview.element().textContent).toMatch(/git status.*…$/u);
  const details = page.getByRole("region", { name: "Background work" });
  await preview.click();
  await expect.element(details).toBeVisible();
  await expect.element(details.getByText(`Codemode ${id}`, { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(details.element().querySelector("pre")?.textContent).toBe(script));
  expect(readTurnItem).toHaveBeenCalledWith(
    expect.objectContaining({ input: expect.objectContaining({ threadId, itemId: "call-1" }) }),
  );
  await screen.getByRole("button", { name: "Stop", exact: true }).click();
  expect(stop.mock.calls[0]?.[0]).toBe(first);
  await preview.click();
  await expect.element(details).not.toBeInTheDocument();
  await screen.rerender(
    view(
      [
        {
          ...first,
          itemId: TurnItemId.make("call-1"),
          description: "const status = await tools.bash({…",
        },
      ],
      true,
    ),
  );
  expect(preview.query()).not.toBeNull();
  await preview.click();
  await expect.element(details.getByText(`Codemode ${id}`, { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(details.element().querySelector("pre")?.textContent).toBe(script));
  await preview.click();
  await screen.rerender(view([second, first]));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  expect(Array.from(details.element().querySelectorAll("pre"), (row) => row.textContent)).toEqual([
    "return build()",
    script,
  ]);
  await details.getByRole("button", { name: "Stop", exact: true }).nth(0).click();
  expect(stop.mock.calls[1]?.[0]).toBe(second);
});

it("distinguishes concurrent Codemode leases and stops the matching task", async () => {
  using _clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-09T00:00:15Z"));
  const first: OrchestrationV2PendingBackgroundTask = {
    taskId: "codemode-7a84f201-487a-4bed-81cb-25df98d45c30",
    description: "Codemode script",
    kind: "background_task",
    startedAt: "2026-11-09T00:00:00Z",
    canStop: true,
  };
  const second = {
    ...first,
    taskId: "codemode-b36fe415-78a3-49f1-9d67-dfce99030317",
    startedAt: "2026-11-09T00:00:05Z",
  };
  const custom = {
    ...first,
    taskId: "codemode-063fe2b1-50b5-494d-b1c9-54ce8b20c8c9",
    description: "Check output",
  };
  const onStop = vi.fn();
  const view = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) => (
    <div style={{ width: 240 }}>
      <ThreadNow
        attention={null}
        goal={null}
        work={
          backgroundWorkNowItems({
            environmentId: EnvironmentId.make("test"),
            threadId: ThreadId.make("thread"),
            locale: undefined,
            tasks,
            turnItems: [],
            renderTaskAction: (pending) => (
              <button type="button" onClick={() => onStop(pending)}>
                Stop
              </button>
            ),
            onOpenThread: () => undefined,
          }).background
        }
      />
    </div>
  );
  await using screen = await render(view([first, second]));
  await expect.element(page.getByText("Codemode script", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  const details = page.getByRole("region", { name: "Background work" });
  const firstLabel = details.getByText("Codemode ex7a84f201", { exact: true });
  const secondLabel = details.getByText("Codemode exb36fe415", { exact: true });
  const stop = details.getByRole("button", { name: "Stop", exact: true });
  await expect.element(firstLabel).toBeVisible();
  await expect.element(secondLabel).toBeVisible();
  const firstRow = firstLabel.element().parentElement;
  const secondRow = secondLabel.element().parentElement;
  expect(firstRow).toBe(stop.nth(0).element().parentElement);
  expect(secondRow).toBe(stop.nth(1).element().parentElement);
  expect(firstRow?.textContent).toContain("15s");
  expect(secondRow?.textContent).toContain("10s");
  await stop.nth(0).click();
  expect(onStop.mock.calls[0]?.[0]).toBe(first);
  await stop.nth(1).click();
  expect(onStop.mock.calls[1]?.[0]).toBe(second);

  await screen.rerender(view([second, custom]));
  await expect.element(firstLabel).not.toBeInTheDocument();
  await expect.element(details.getByText("Check output", { exact: true })).toBeVisible();
  expect(secondLabel.element().parentElement).toBe(secondRow);
  expect(secondRow?.textContent).toContain("10s");
  expect(secondRow).toBe(stop.nth(0).element().parentElement);
  await stop.nth(0).click();
  expect(onStop.mock.calls[2]?.[0]).toBe(second);
});

it("places single-task actions on both the user-action and background lines", async () => {
  const waiting = {
    taskId: "login",
    description: "Sign in",
    kind: "background_task" as const,
    needsUserAction: true as const,
    startedAt: "2026-11-09T00:00:00Z",
  };
  const running = { taskId: "build", description: "Build app", kind: "command" as const };
  const renderTaskAction = vi.fn((task: OrchestrationV2PendingBackgroundTask) => (
    <button type="button">Cancel {task.description}</button>
  ));
  const { userAction, background } = backgroundWorkNowItems({
    environmentId: EnvironmentId.make("test"),
    threadId: ThreadId.make("thread"),
    locale: undefined,
    tasks: [waiting, running],
    turnItems: [],
    renderTaskAction,
    onOpenThread: () => undefined,
  });
  await using screen = await render(
    <ThreadNow attention={userAction} work={background} goal={null} />,
  );
  const attention = screen.getByRole("alert");
  await expect.element(attention.getByText(/^Waiting on you/)).toBeVisible();
  const signInAction = screen.getByRole("button", { name: "Cancel Sign in" });
  await expect.element(signInAction).toBeVisible();
  expect(signInAction.element().closest("[data-thread-now-line]")).toBe(
    attention.element().closest("[data-thread-now-line]"),
  );
  await expect.element(screen.getByRole("button", { name: "Cancel Build app" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Stop", exact: true }))
    .not.toBeInTheDocument();
  expect(renderTaskAction.mock.calls[0]?.[0]).toBe(waiting);
  expect(renderTaskAction.mock.calls[1]?.[0]).toBe(running);
});
