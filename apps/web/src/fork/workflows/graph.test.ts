import type { WorkflowRunDetail, WorkflowStep, WorkflowSummary } from "@t3tools/contracts/workflow";
import { describe, expect, it } from "vite-plus/test";

import { workflowGraphNodes } from "./graph";

const time = "2026-01-01T00:00:00.000Z";
const later = "2026-01-01T00:00:01.000Z";
const definition: WorkflowSummary = {
  name: "review",
  version: 1,
  triggers: [],
  graph: {
    nodes: [
      { id: "start", label: "Start", step: "start-*", next: [{ to: "work", label: "Go" }] },
      {
        id: "work",
        label: "Work",
        step: "work-*",
        next: [{ to: "work" }, { to: "start" }, { to: "done" }],
      },
      { id: "done", label: "Done", step: "work-done" },
    ],
  },
};

function step(name: string, changes: Partial<WorkflowStep> = {}): WorkflowStep {
  return {
    name,
    kind: "step",
    status: "completed",
    attempts: 1,
    detail: null,
    threadId: null,
    environmentId: null,
    result: null,
    said: null,
    startedAt: time,
    endedAt: time,
    ...changes,
  };
}

function detail(steps: WorkflowStep[], endedAt: string | null = null): WorkflowRunDetail {
  return {
    steps,
    references: [],
    run: {
      runId: "run",
      workflow: "review",
      version: 1,
      title: "Review",
      status: endedAt ? "stopped" : "running",
      detail: null,
      result: null,
      pauses: 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      startedAt: time,
      updatedAt: time,
      endedAt,
    },
  };
}

describe(workflowGraphNodes, () => {
  it("keeps declared order and marks self-loops and repeated passes in recorded order", () => {
    const work = step("work-one", { attempts: 3 });
    const running = step("work-three", { status: "running", endedAt: null });
    const steps = [
      step("start-one"),
      work,
      step("work-again"),
      step("start-two"),
      step("work-two"),
      step("start-three"),
      running,
    ];
    const nodes = workflowGraphNodes(definition, detail(steps));
    expect(nodes.map(({ id, visits, current }) => ({ id, visits, current }))).toEqual([
      { id: "declared:start", visits: [1, 2, 3], current: false },
      { id: "declared:work", visits: [1, 1, 2, 3], current: true },
      { id: "declared:done", visits: [], current: false },
    ]);
    expect(nodes[1]?.history).toEqual([work, steps[2], steps[4], running]);
    expect(nodes.map(({ paths }) => paths)).toEqual([
      [{ to: 1, label: "Go", passes: [1, 2, 3] }],
      [
        { to: 1, passes: [1] },
        { to: 0, passes: [1, 2] },
        { to: 2, passes: [] },
      ],
      [],
    ]);
  });

  it("does not infer paths across unknown, overlapping, or ambiguously linked steps", () => {
    const [start, work, done] = definition.graph!.nodes;
    const custom = {
      ...definition,
      graph: {
        nodes: [
          start!,
          {
            ...work!,
            next: [
              { to: "done", label: "A" },
              { to: "done", label: "B" },
            ],
          },
          done!,
        ],
      },
    };
    const running = step("work-live", { status: "running", endedAt: null });
    const nodes = workflowGraphNodes(
      custom,
      detail(
        [
          step("start-one", { endedAt: later }),
          step("work-one"),
          step("work-done"),
          step("start-two"),
          step("unknown"),
          running,
        ],
        later,
      ),
    );
    expect(nodes.map(({ current }) => current)).toEqual([false, false, false, false]);
    expect(nodes[2]?.history.map(({ name }) => name)).toEqual(["work-done"]);
    expect(nodes[3]).toMatchObject({
      id: "observed:unknown",
      visits: [2],
      paths: [],
    });
    expect(nodes.flatMap(({ paths }) => paths)).toEqual([
      { to: 1, label: "Go", passes: [] },
      { to: 2, label: "A", passes: [] },
      { to: 2, label: "B", passes: [] },
    ]);
  });

  it("highlights only unambiguous paths through unrecorded routes and completed exits", () => {
    const nodes = [
      { id: "start", label: "Start", step: "start", next: [{ to: "route" }] },
      { id: "route", label: "Route", next: [{ to: "work" }, { to: "other" }] },
      { id: "other", label: "Other", step: "other" },
      { id: "work", label: "Work", step: "work", next: [{ to: "done" }] },
      { id: "done", label: "Done" },
    ];
    const run = detail([step("start"), step("work")], later);
    const paths = (status: "completed" | "stopped") =>
      workflowGraphNodes(
        { ...definition, graph: { nodes } },
        { ...run, run: { ...run.run, status } },
      ).flatMap((node) => node.paths.map((path) => path.passes));
    expect(paths("completed")).toEqual([[1], [1], [], [1]]);
    expect(paths("stopped")).toEqual([[1], [1], [], []]);
    nodes[1]!.next!.push({ to: "route" });
    expect(paths("completed")).toEqual([[], [], [], [], [1]]);
  });

  it("identifies agent steps from recorded history with or without a graph", () => {
    const agent = step("work-one", { kind: "agent" });
    const run = detail([agent, step("work-two")]);
    expect(workflowGraphNodes(undefined, run).map((node) => node.agent)).toEqual([true, false]);
    expect(workflowGraphNodes(definition, run).map((node) => node.agent)).toEqual([
      false,
      true,
      false,
    ]);
  });

  it("preserves a declared model step when its first visit records setup work", () => {
    const model = {
      ...definition,
      graph: { nodes: [{ id: "work", label: "Work", step: "work-*", agent: true }] },
    };
    expect(workflowGraphNodes(model, detail([step("work-setup")]))[0]?.agent).toBe(true);
  });

  it("starts at pass one even when the entry is missing or visited late", () => {
    expect(workflowGraphNodes(definition, null).map(({ visits }) => visits)).toEqual([[], [], []]);
    const nodes = workflowGraphNodes(definition, detail([step("work-one"), step("start-one")]));
    expect(nodes.map(({ visits }) => visits)).toEqual([[1], [1], []]);
    const observed = workflowGraphNodes(undefined, detail([step("start-one"), step("start-one")]));
    expect(observed.map(({ visits }) => visits)).toEqual([[1], [1]]);
  });
});
