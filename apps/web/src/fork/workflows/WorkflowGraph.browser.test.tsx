import type {
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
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
  await screen.getByRole("button", { name: /^2 Reply/ }).click();
  await screen.getByText("Open agent thread").click();
  expect(screen.getByRole("dialog").query()).toBeNull();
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

it.each([280, 980])(
  "labels both directions and distinguishes AI from the current step at %ipx",
  async (width) => {
    const nodes = [
      {
        id: "check",
        label: "Check",
        step: "read-*",
        next: [
          { to: "check", label: "Retry" },
          { to: "reply", label: "New feedback" },
          { to: "done" },
        ],
      },
      {
        id: "reply",
        label: "Reply",
        step: "reply",
        agent: true,
        next: [
          { to: "check", label: "Work complete" },
          { to: "done", label: "A" },
          { to: "done", label: "B" },
        ],
      },
      { id: "done", label: "Done" },
    ];
    const ui = (steps: WorkflowStep[]) => (
      <div style={{ width }}>
        <WorkflowGraph
          snapshot={{
            ...snapshot,
            workflows: [{ name: "monitor", version: 1, triggers: [], graph: { nodes } }],
          }}
          workflow="monitor"
          detail={{ ...detail, steps }}
        />
      </div>
    );
    await using screen = await render(ui([]));
    const list = screen.getByRole("list").element();
    const [check, reply] = list.querySelectorAll("button");
    const ai = getComputedStyle(reply!).backgroundColor;
    expect(ai).not.toBe(getComputedStyle(check!).backgroundColor);
    expect(reply!.textContent).toContain("AI");
    const labels = [...list.querySelectorAll("[data-edge]")];
    expect(labels.map((label) => label.textContent).sort()).toEqual([
      "A / B",
      "Continue",
      "New feedback",
      "Retry",
      "Work complete",
    ]);
    const cards = [...list.querySelectorAll("button")];
    for (const [index, label] of labels.entries()) {
      const box = label.getBoundingClientRect();
      for (const other of [...cards, ...labels.slice(0, index)]) {
        const rect = other.getBoundingClientRect();
        expect(
          box.bottom <= rect.top ||
            box.top >= rect.bottom ||
            box.right <= rect.left ||
            box.left >= rect.right,
        ).toBe(true);
      }
    }
    expect(list.scrollWidth).toBe(list.clientWidth);
    await screen.rerender(
      ui([step, { ...step, name: "reply", kind: "agent", status: "running", endedAt: null }]),
    );
    expect(reply!.getAttribute("aria-current")).toBe("step");
    expect(getComputedStyle(reply!).backgroundColor).toBe(ai);
    expect(getComputedStyle(reply!).borderColor).not.toBe(getComputedStyle(check!).borderColor);
  },
);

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
  await screen.getByRole("button", { name: /^1 Check/ }).click();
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
  const list = screen.getByRole("list").element();
  const taken = list.querySelectorAll("path[stroke]:not([stroke-dasharray])");
  expect(taken).toHaveLength(2);
  const swatch = screen.getByText("Paths taken").element().querySelector("span")!;
  for (const path of taken) {
    expect(getComputedStyle(path).stroke).toBe(getComputedStyle(swatch).borderTopColor);
  }
  expect(list.querySelectorAll("path[stroke-dasharray]")).toHaveLength(1);
  expect(list.querySelector('[aria-current="step"]')?.textContent).toContain("Reply");
  expect(screen.getByRole("heading", { name: "Check" }).query()).not.toBeNull();
  await screen.getByRole("dialog").getByText("New feedback").click();
  await screen.getByText("Open agent thread").click();
  expect(openRun).toHaveBeenCalledWith(agent);
  await screen.getByRole("button", { name: /^2 Reply/ }).click();
  await screen.getByRole("dialog").getByText("Refresh").click();
  expect(screen.getByRole("dialog").getByText("Retry", { exact: true }).query()).not.toBeNull();
  await screen.getByRole("dialog").getByText("New feedback").click();
  expect(screen.getByText("Open agent thread").query()).not.toBeNull();
});

it("keeps the whole graph in the page on phones and scrolls long lists independently on desktop", async () => {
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
  const scroll = viewport.scrollTop;
  const dialog = screen.getByRole("dialog").element();
  const bounds = dialog.getBoundingClientRect();
  expect(bounds.top).toBeGreaterThan(top);
  expect(bounds.bottom).toBeLessThan(top + viewport.clientHeight);
  expect(dialog.scrollHeight).toBeGreaterThan(dialog.clientHeight);
  await screen.getByRole("dialog").getByText("New feedback").click();
  expect(viewport.scrollTop).toBe(scroll);
  expect(screen.getByRole("dialog").element().scrollTop).toBe(0);
  expect(screen.getByRole("heading", { name: "Reply" }).query()).not.toBeNull();
  await screen.getByRole("button", { name: "Close details" }).click();
  expect(screen.getByRole("dialog").query()).toBeNull();
  await screen.getByRole("button", { name: "Current: Reply" }).click();
  const current = screen.getByRole("button", { name: /^2 Reply/ }).element();
  expect(current.getBoundingClientRect().top).toBeGreaterThanOrEqual(top);
  expect(current.getBoundingClientRect().bottom).toBeLessThanOrEqual(top + viewport.clientHeight);
});

it("recenters within a clipped card when a refresh warning moves the graph", async () => {
  const card = (stale: boolean) => (
    <div style={{ width: 360, height: 250, overflow: "auto", overflowAnchor: "none" }}>
      <div>
        {stale && (
          <p role="alert" style={{ height: 32 }}>
            Retrying…
          </p>
        )}
        <WorkflowGraph
          standalone
          snapshot={snapshot}
          workflow="monitor"
          detail={{ ...detail, steps: [step] }}
        />
      </div>
    </div>
  );
  await using screen = await render(card(false));
  await screen.getByRole("button", { name: /^1 Check/ }).click();
  const graph = screen.getByRole("region").element();
  const dialog = screen.getByRole("dialog").element();
  const bottom = dialog.getBoundingClientRect().bottom;
  await screen.rerender(card(true));
  await expect.poll(() => dialog.getBoundingClientRect().bottom).toBeCloseTo(bottom, 0);
  expect(dialog.getBoundingClientRect().top).toBeGreaterThan(graph.getBoundingClientRect().top);
  await screen.rerender(card(false));
  await expect.poll(() => dialog.getBoundingClientRect().bottom).toBeCloseTo(bottom, 0);
});

it("centers details in the expanded card instead of its inline placeholder", async () => {
  const card = (expanded: boolean) => (
    <div style={{ height: 210, overflow: "hidden" }}>
      <div style={{ position: expanded ? "fixed" : "relative", inset: 0, overflow: "auto" }}>
        <WorkflowGraph
          snapshot={snapshot}
          workflow="monitor"
          detail={{ ...detail, steps: [{ ...step, detail: "long detail ".repeat(160) }] }}
        />
      </div>
    </div>
  );
  await using screen = await render(card(false));
  await screen.getByRole("button", { name: /^1 Check/ }).click();
  const graph = screen.getByRole("region").element();
  const dialog = screen.getByRole("dialog").element();
  expect(dialog.getBoundingClientRect().height).toBeLessThan(210);
  await screen.rerender(card(true));
  await expect.poll(() => dialog.getBoundingClientRect().height).toBeGreaterThan(320);
  const area = graph.getBoundingClientRect();
  const box = dialog.getBoundingClientRect();
  expect(box.top + box.bottom).toBeCloseTo(area.top + area.bottom, 0);
  await screen.rerender(card(false));
  await expect.poll(() => dialog.getBoundingClientRect().height).toBeLessThan(210);
});

it.each([360, 980])("centers details only inside the graph at %ipx", async (width) => {
  const outside = vi.fn();
  await using screen = await render(
    <div style={{ width }}>
      <button type="button" onClick={outside}>
        Outside graph
      </button>
      <WorkflowGraph
        snapshot={snapshot}
        workflow="monitor"
        detail={{ ...detail, steps: [{ ...step, detail: "long detail ".repeat(160) }] }}
      />
    </div>,
  );
  const graph = screen.getByRole("region").element();
  const list = screen.getByRole("list").element();
  const trigger = screen.getByRole("button", { name: /^1 Check/ });
  const before = list.getBoundingClientRect();
  expect(screen.getByRole("dialog").query()).toBeNull();
  expect(screen.getByText("Selected step").query()).toBeNull();
  await trigger.click();
  const dialog = screen.getByRole("dialog").element();
  expect(dialog.matches(":modal")).toBe(false);
  expect(graph.contains(dialog)).toBe(true);
  expect(list.closest("[inert]")).not.toBeNull();
  expect(list.getBoundingClientRect()).toEqual(before);
  const box = dialog.getBoundingClientRect();
  const area = graph.getBoundingClientRect();
  expect(box.width).toBeLessThan(area.width);
  expect(box.height).toBeLessThan(area.height);
  expect(box.height).toBeGreaterThan(320);
  expect(box.left + box.right).toBeCloseTo(area.left + area.right, 0);
  expect(box.top + box.bottom).toBeCloseTo(area.top + area.bottom, 0);
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Close details" }).element(),
  );
  await userEvent.keyboard("{Escape}");
  expect(screen.getByRole("dialog").query()).toBeNull();
  expect(document.activeElement).toBe(trigger.element());
  await trigger.click();
  await screen.getByRole("button", { name: "Outside graph" }).click();
  expect(outside).toHaveBeenCalledOnce();
  await screen.getByRole("region").click({ position: { x: 4, y: 4 }, force: true });
  expect(screen.getByRole("dialog").query()).toBeNull();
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

it("keeps the current step highlighted while inspecting another step and its earlier visits", async () => {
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
  const list = screen.getByRole("list").element();
  const reply = screen.getByRole("list").getByRole("button", { name: /^2 Reply/ });
  await reply.click();
  expect(list.querySelector('[aria-pressed="true"]')?.textContent).toContain("Reply");
  expect(list.querySelector('[aria-current="step"]')?.textContent).toContain("Check");
  expect(screen.getByText("2s", { exact: true }).query()).not.toBeNull();
  expect(
    screen.getByRole("dialog").getByText("Refresh").element().closest("button")?.textContent,
  ).toContain("Pass 1");
  await screen.getByRole("dialog").getByText("Refresh").click();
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
