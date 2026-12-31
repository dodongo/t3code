import type {
  WorkflowGraph,
  WorkflowRunDetail,
  WorkflowStep,
  WorkflowSummary,
} from "@t3tools/contracts/workflow";
import type { McpAppReference } from "@t3tools/shared/mcpApp";

export type GraphTarget = { runId: string } | { workflow: string };

export function workflowGraphTarget(app: McpAppReference): GraphTarget | null {
  if (
    app.server !== "t3-workflow" ||
    app.tool !== "visualize" ||
    (app.attachmentId !== "builtin:workflow-graph" && !app.attachmentId.endsWith("-html"))
  )
    return null;
  const match = /^ui:\/\/t3-workflow\/(run|definition)\/([^/?#]+)$/.exec(app.resourceUri);
  if (!match?.[2]) return null;
  try {
    const name = decodeURIComponent(match[2]);
    return match[1] === "run" ? { runId: name } : { workflow: name };
  } catch {
    return null;
  }
}

type Node = WorkflowGraph["nodes"][number];
export interface GraphNode extends Node {
  readonly history: WorkflowStep[];
  readonly current: boolean;
}

export function workflowGraphNodes(
  definition: WorkflowSummary | undefined,
  detail: WorkflowRunDetail | null,
) {
  const graph = definition?.graph;
  const steps = detail?.steps ?? [];
  const active = detail?.run.endedAt === null;
  const nodes: GraphNode[] = (graph?.nodes ?? []).map((node) => ({
    ...node,
    id: `declared:${node.id}`,
    history: [],
    current: false,
  }));
  const exact = new Map(nodes.map((node) => [node.step, node]));
  const prefixes = nodes
    .filter((node) => node.step?.endsWith("*"))
    .sort((a, b) => (b.step?.length ?? 0) - (a.step?.length ?? 0));
  for (const step of steps) {
    const match =
      exact.get(step.name) ??
      prefixes.find((node) => step.name.startsWith(node.step?.slice(0, -1) ?? ""));
    if (match) match.history.push(step);
    else
      nodes.push({
        id: `observed:${step.name}`,
        label: step.name,
        history: [step],
        current: false,
      });
  }
  return nodes.map((node) => ({
    ...node,
    current: active && node.history.some((step) => step.status === "running"),
  }));
}
