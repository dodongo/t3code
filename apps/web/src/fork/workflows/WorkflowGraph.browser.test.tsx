import type {
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import {
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "~/components/workflows/workflowPane.logic";
import { WorkflowGraph } from "./WorkflowGraph";
import { workflowGraphTarget } from "./graph";

it("opens native agent links beside existing tabs without navigating away", async () => {
  let panes: WorkflowPaneState = { pane: [{ thread: "first" }] };
  await using screen = await render(
    <div style={{ width: 980 }}>
      <WorkflowGraph
        snapshot={snapshot}
        workflow="monitor"
        detail={{
          ...detail,
          steps: [
            { ...step, name: "agent", kind: "agent", threadId: "new", environmentId: "peer" },
          ],
        }}
        openRun={() => {
          throw new Error("unexpected navigation");
        }}
        onOpenThread={({ threadId, environmentId }) => {
          panes = toggleWorkflowPaneTab(panes, {
            thread: threadId,
            ...(environmentId ? { env: environmentId } : {}),
          });
        }}
      />
    </div>,
  );
  await screen.getByText("Open agent thread").click();
  expect(panes.pane).toEqual([{ thread: "first" }, { thread: "new", env: "peer" }]);
  expect(screen.getByText("Open run").query()).toBeNull();
});

const startedAt = "2026-01-01T00:00:00Z";
const detail: WorkflowRunDetail = {
  run: {
    runId: "123",
    workflow: "monitor",
    version: 1,
    title: "Watch",
    status: "waiting",
    detail: null,
    result: null,
    pauses: 0,
    retired: false,
    resumesAt: null,
    parentRunId: null,
    parentStep: null,
    startedAt,
    updatedAt: startedAt,
    endedAt: null,
  },
  references: [],
  steps: [],
};
const step: WorkflowStep = {
  name: "read-1",
  kind: "step",
  status: "completed",
  attempts: 2,
  detail: null,
  threadId: null,
  environmentId: null,
  result: "ready",
  said: null,
  startedAt,
  endedAt: startedAt,
};
const snapshot: WorkflowRunsSnapshot = {
  workflows: [
    { name: "scan", version: 1, triggers: ["every 2m"] },
    {
      name: "monitor",
      version: 1,
      triggers: [],
      graph: {
        triggeredBy: "scan",
        nodes: [
          {
            id: "check",
            label: "Check",
            step: "read-*",
            next: [
              { to: "act", label: "New feedback" },
              { to: "check", label: "Retry" },
            ],
          },
          { id: "act", label: "Reply", step: "agent", next: [{ to: "check", label: "Refresh" }] },
        ],
      },
    },
  ],
  runs: [detail.run],
  questions: [],
};

it("shows unvisited paths, follows execution and inspects earlier visits without running anything", async () => {
  const openRun = vi.fn();
  const ui = (steps: WorkflowStep[]) => (
    <div style={{ width: 980 }}>
      <WorkflowGraph
        snapshot={snapshot}
        workflow="monitor"
        detail={{ ...detail, steps }}
        openRun={openRun}
      />
    </div>
  );
  const steps = [
    step,
    {
      ...step,
      name: "read-2",
      status: "running",
      endedAt: null,
      result: null,
    } satisfies WorkflowStep,
  ];
  await using screen = await render(ui(steps));
  expect(screen.getByText("every 2m").query()).not.toBeNull();
  expect(screen.getByText("Current: Check").query()).not.toBeNull();
  expect(screen.getByText("Not run").query()).not.toBeNull();
  await screen.getByRole("button", { name: /Pass 1.*completed/ }).click();
  await screen.getByText("Output").click();
  expect(screen.getByText('"ready"').query()).not.toBeNull();
  const agent = {
    ...step,
    name: "agent",
    kind: "agent",
    status: "running",
    endedAt: null,
    threadId: "thread",
  } satisfies WorkflowStep;
  await screen.rerender(ui([step, { ...step, name: "read-2" }, agent]));
  expect(screen.getByText("Current: Reply").query()).not.toBeNull();
  await screen.getByText("Open agent thread").click();
  expect(openRun).toHaveBeenCalledWith(agent);
  await screen.getByText("Refresh").click();
  expect(screen.getByText("Retry", { exact: true }).query()).not.toBeNull();
  await screen.getByText("New feedback").click();
  expect(screen.getByText("Open agent thread").query()).not.toBeNull();
});

it("keeps the whole graph in the page on phones and scrolls the list independently beside details", async () => {
  const ui = (width: number) => (
    <div style={{ width }}>
      <WorkflowGraph
        standalone
        snapshot={snapshot}
        workflow="monitor"
        detail={{
          ...detail,
          run: { ...detail.run, version: 2 },
          steps: Array.from({ length: 9 }, (_, i) => ({ ...step, name: `step-${i}` })),
        }}
      />
    </div>
  );
  await using screen = await render(ui(360));
  const list = screen.getByRole("list").element();
  expect(list.scrollHeight).toBe(list.clientHeight);
  expect(list.scrollTop).toBe(0);
  await screen.rerender(ui(800));
  await expect.poll(() => list.scrollHeight > list.clientHeight).toBe(true);
  await expect.poll(() => list.scrollTop, { timeout: 1000 }).toBeGreaterThan(0);
});

it("reveals newly selected details and jumps back to the current node on phones", async () => {
  await using screen = await render(
    <div style={{ width: 360, height: 300, overflowY: "auto" }}>
      <WorkflowGraph
        standalone
        snapshot={snapshot}
        workflow="monitor"
        detail={{
          ...detail,
          steps: [
            { ...step, detail: "long detail ".repeat(120) },
            { ...step, name: "agent", status: "running", endedAt: null },
          ],
        }}
      />
    </div>,
  );
  const viewport = screen.getByRole("region").element().parentElement;
  if (!viewport) throw new Error("Missing graph viewport");
  const top = viewport.getBoundingClientRect().top;
  await screen.getByRole("button", { name: /^1 Check/ }).click();
  const heading = screen.getByRole("heading", { name: "Check" }).element();
  const sheet = screen.getByRole("dialog").element();
  expect(sheet.matches(":modal")).toBe(true);
  expect(sheet.getBoundingClientRect().bottom).toBeCloseTo(window.innerHeight, 0);
  expect(heading.getBoundingClientRect().top).toBeGreaterThanOrEqual(
    sheet.getBoundingClientRect().top,
  );
  await screen.getByText("New feedback").click();
  expect(screen.getByRole("heading", { name: "Reply" }).query()).not.toBeNull();
  await screen.getByRole("button", { name: "Close details" }).click();
  expect(screen.getByRole("dialog").query()).toBeNull();
  await screen.getByRole("button", { name: "Current: Reply" }).click();
  const current = screen.getByRole("button", { name: /^2 Reply/ }).element();
  expect(current.getBoundingClientRect().top).toBeGreaterThanOrEqual(top);
  expect(current.getBoundingClientRect().bottom).toBeLessThanOrEqual(top + viewport.clientHeight);
});

it("dismisses narrow step details before switching to an agent thread", async () => {
  const onOpenThread = vi.fn();
  await using screen = await render(
    <div style={{ width: 360 }}>
      <WorkflowGraph
        workflow="monitor"
        snapshot={snapshot}
        detail={{
          ...detail,
          steps: [
            { ...step, name: "agent", kind: "agent", threadId: "new", environmentId: "peer" },
          ],
        }}
        onOpenThread={onOpenThread}
      />
    </div>,
  );
  await screen
    .getByRole("list")
    .getByRole("button", { name: /^2 Reply/ })
    .click();
  await screen.getByText("Open agent thread").click();
  expect(onOpenThread).toHaveBeenCalledWith({ threadId: "new", environmentId: "peer" });
  expect(screen.getByRole("dialog").query()).toBeNull();
});

it("keeps the live path highlighted while inspecting another step and its earlier visits", async () => {
  const ui = (width: number) => (
    <div style={{ width }}>
      <WorkflowGraph
        workflow="monitor"
        snapshot={snapshot}
        detail={{
          ...detail,
          steps: [
            step,
            { ...step, name: "agent", status: "failed", endedAt: "2026-01-01T00:00:02Z" },
            {
              ...step,
              name: "read-2",
              status: "running",
              startedAt: "2026-01-01T00:00:03Z",
              endedAt: null,
            },
          ],
        }}
      />
    </div>
  );
  await using screen = await render(ui(1150));
  const reply = screen.getByRole("list").getByRole("button", { name: /^2 Reply/ });
  await reply.click();
  expect(reply.element().getAttribute("aria-pressed")).toBe("true");
  expect(
    screen
      .getByRole("list")
      .getByRole("button", { name: /^1 Check/ })
      .element()
      .getAttribute("aria-current"),
  ).toBe("step");
  expect(screen.getByText("2s", { exact: true }).query()).not.toBeNull();
  expect(screen.getByText("Refresh").element().closest("button")?.textContent).toContain("Pass 1");
  const earlier = screen.getByText("Earlier passes").element().querySelector("span");
  expect(earlier).not.toBeNull();
  expect(
    Array.from(
      screen.container.querySelectorAll("path[stroke]"),
      (path) => getComputedStyle(path).stroke,
    ),
  ).toContain(getComputedStyle(earlier!).borderTopColor);
  await screen.getByRole("button", { name: "Current: Check" }).click();
  expect(screen.getByRole("heading", { name: "Check" }).query()).not.toBeNull();
  await screen.getByRole("button", { name: "Close details" }).click();
  expect(screen.getByRole("heading", { name: "Check" }).query()).toBeNull();
  await screen.getByRole("button", { name: /^1 Check/ }).click();
  expect(screen.getByRole("heading", { name: "Check" }).query()).not.toBeNull();
});

it("offers expansion only when the host supports it", async () => {
  const onExpand = vi.fn();
  const props = { snapshot, workflow: "monitor", detail };
  await using screen = await render(
    <div style={{ width: 280 }}>
      <WorkflowGraph {...props} onExpand={onExpand} />
    </div>,
  );
  const expand = screen.getByRole("button", { name: "Expand diagram" });
  const target = expand.element().getBoundingClientRect();
  const title = screen.getByText("monitor", { exact: true }).element().getBoundingClientRect();
  expect(target.top).toBeLessThan(title.bottom);
  expect(target.left).toBeGreaterThan(title.right);
  expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
  await expand.click();
  expect(onExpand).toHaveBeenCalledOnce();
  await screen.rerender(<WorkflowGraph {...props} />);
  expect(expand.query()).toBeNull();
});

it("does not overlay a different definition version or mark stale running steps current", async () => {
  await using screen = await render(
    <WorkflowGraph
      snapshot={snapshot}
      workflow="monitor"
      detail={{
        ...detail,
        run: { ...detail.run, version: 2, endedAt: startedAt, status: "cancelled" },
        steps: [{ ...step, status: "running" }],
      }}
      openRun={vi.fn()}
    />,
  );
  expect(screen.getByText("Recorded steps only").query()).not.toBeNull();
  expect(screen.getByText("Check").query()).toBeNull();
  expect(screen.getByText("every 2m").query()).toBeNull();
  expect(screen.getByText(/Current:/).query()).toBeNull();
});

it("reserves only matching built-in workflow cards", () => {
  const app = {
    server: "t3-workflow",
    tool: "visualize",
    attachmentId: "builtin:workflow-graph",
    resourceUri: "ui://t3-workflow/definition/demo%2Fscan",
  };
  expect(workflowGraphTarget(app)).toEqual({ workflow: "demo/scan" });
  expect(workflowGraphTarget({ ...app, attachmentId: "thread-app-id-html" })).toEqual({
    workflow: "demo/scan",
  });
  expect(workflowGraphTarget({ ...app, resourceUri: "ui://t3-workflow/run/123" })).toEqual({
    runId: "123",
  });
  expect(workflowGraphTarget({ ...app, attachmentId: "file" })).toBeNull();
  expect(workflowGraphTarget({ ...app, server: "other" })).toBeNull();
  expect(workflowGraphTarget({ ...app, resourceUri: "ui://t3-workflow/run/%61" })).toBeNull();
  expect(workflowGraphTarget({ ...app, resourceUri: "ui://t3-workflow/run/%" })).toBeNull();
});
