import type {
  WorkflowRunDetail,
  WorkflowRunsSnapshot,
  WorkflowStep,
} from "@t3tools/contracts/workflow";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "~/components/workflows/workflowPane.logic";
import { LiveWorkflowGraph, WorkflowGraph } from "./WorkflowGraph";
import { workflowGraphTarget } from "./graph";

const navigate = vi.hoisted(() => vi.fn());
vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: () => navigate,
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => snapshot) as never,
      workflowRun: (() => ({
        ...detail,
        steps: [{ ...step, name: "agent", kind: "agent", threadId: "new", environmentId: "peer" }],
      })) as never,
    },
  };
});
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((data: unknown) => ({ data, error: null })) as never,
}));

it("opens native agent links beside existing tabs without navigating away", async () => {
  let panes: WorkflowPaneState = { pane: [{ thread: "first" }] };
  await using screen = await render(
    <LiveWorkflowGraph
      environmentId={EnvironmentId.make("local")}
      target={{ runId: detail.run.runId }}
      onOpenThread={({ threadId, environmentId }) => {
        panes = toggleWorkflowPaneTab(panes, {
          thread: threadId,
          ...(environmentId ? { env: environmentId } : {}),
        });
      }}
    />,
  );
  await screen.getByText("Open agent thread").click();
  expect(panes.pane).toEqual([{ thread: "first" }, { thread: "new", env: "peer" }]);
  expect(navigate).not.toHaveBeenCalled();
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
    <WorkflowGraph
      snapshot={snapshot}
      workflow="monitor"
      detail={{ ...detail, steps }}
      inline
      openRun={openRun}
    />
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
  await screen.getByRole("combobox").selectOptions("read-1");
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
  expect(screen.getByText("Retry").query()).not.toBeNull();
  await screen.getByText("New feedback").click();
  expect(screen.getByText("Open agent thread").query()).not.toBeNull();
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
      inline={false}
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
  expect(workflowGraphTarget({ ...app, resourceUri: "ui://t3-workflow/run/123" })).toEqual({
    runId: "123",
  });
  expect(workflowGraphTarget({ ...app, attachmentId: "file" })).toBeNull();
  expect(workflowGraphTarget({ ...app, server: "other" })).toBeNull();
  expect(workflowGraphTarget({ ...app, resourceUri: "ui://t3-workflow/run/%" })).toBeNull();
});
