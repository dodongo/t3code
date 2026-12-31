import type {
  WorkflowGraph,
  WorkflowRunDetail,
  WorkflowStep,
  WorkflowSummary,
} from "@t3tools/contracts/workflow";
import type { McpAppReference } from "@t3tools/shared/mcpApp";

import { parseWorkflowGraphUri, type GraphTarget } from "@t3tools/shared/workflowRunLinks";

export function workflowGraphTarget(app: McpAppReference): GraphTarget | null {
  if (
    app.server !== "t3-workflow" ||
    app.tool !== "visualize" ||
    (app.attachmentId !== "builtin:workflow-graph" && !app.attachmentId.endsWith("-html"))
  )
    return null;
  return parseWorkflowGraphUri(app.resourceUri);
}

type Node = WorkflowGraph["nodes"][number];
export interface GraphNode extends Node {
  readonly history: WorkflowStep[];
  readonly current: boolean;
  readonly visits: number[];
  readonly paths: { to: number; label?: string; passes: number[] }[];
  readonly latestPass: number;
}

export function workflowGraphNodes(
  definition: WorkflowSummary | undefined,
  detail: WorkflowRunDetail | null,
) {
  const graph = definition?.graph;
  const steps = detail?.steps ?? [];
  const active = detail?.run.endedAt === null;
  const declared = graph?.nodes ?? [];
  const indices = new Map(declared.map((node, index) => [node.id, index]));
  const nodes: GraphNode[] = declared.map((node) => ({
    ...node,
    id: `declared:${node.id}`,
    history: [],
    visits: [],
    paths: (node.next ?? []).flatMap(({ to, ...edge }) => {
      const index = indices.get(to);
      return index === undefined ? [] : [{ ...edge, to: index, passes: [] }];
    }),
    latestPass: 1,
    current: false,
  }));
  const exact = new Map(nodes.map((node) => [node.step, node]));
  const prefixes = nodes
    .filter((node) => node.step?.endsWith("*"))
    .sort((a, b) => (b.step?.length ?? 0) - (a.step?.length ?? 0));
  const entry = nodes[0];
  let pass = 1;
  let previous: { node: GraphNode; endedAt: string | null } | undefined;
  for (const step of steps) {
    const match =
      exact.get(step.name) ??
      prefixes.find((node) => step.name.startsWith(node.step?.slice(0, -1) ?? ""));
    if (match) {
      if (previous && previous.endedAt !== null && previous.endedAt <= step.startedAt) {
        const destination = nodes.indexOf(match);
        const paths = previous.node.paths.filter(({ to }) => to === destination);
        const path = paths.length === 1 ? paths[0] : undefined;
        if (path && path.passes.at(-1) !== pass) path.passes.push(pass);
      }
      if (match === entry && match.history.length > 0) pass += 1;
      match.history.push(step);
      match.visits.push(pass);
      previous = { node: match, endedAt: step.endedAt };
    } else {
      previous = undefined;
      nodes.push({
        id: `observed:${step.name}`,
        label: step.name,
        history: [step],
        visits: [pass],
        paths: [],
        latestPass: 1,
        current: false,
      });
    }
  }
  return nodes.map((node) => ({
    ...node,
    latestPass: pass,
    current: active && node.history.some((step) => step.status === "running"),
  }));
}
