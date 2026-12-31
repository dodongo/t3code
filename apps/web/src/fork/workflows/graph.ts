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
    current: false,
  }));
  const exact = new Map(nodes.map((node) => [node.step, node]));
  const prefixes = nodes
    .filter((node) => node.step?.endsWith("*"))
    .sort((a, b) => (b.step?.length ?? 0) - (a.step?.length ?? 0));
  const routes = new Map<number, number[]>();
  nodes.forEach((node, index) => {
    if (node.step) return;
    for (const { to } of node.paths) {
      const sources = routes.get(to) ?? [];
      sources.push(index);
      routes.set(to, sources);
    }
  });
  const recordPath = (source: GraphNode, destination: number | undefined, pass: number) => {
    const reachable = new Set(destination === undefined ? [] : [destination]);
    for (const index of reachable) {
      for (const route of routes.get(index) ?? []) reachable.add(route);
    }
    let cursor = source;
    const chain: GraphNode["paths"] = [];
    while (cursor.paths.length) {
      const options =
        destination === undefined
          ? cursor.paths
          : cursor.paths.filter(({ to }) => reachable.has(to));
      const edge = options[0];
      if (!edge || options.length !== 1 || chain.length >= declared.length) return;
      chain.push(edge);
      if (edge.to === destination) break;
      cursor = nodes[edge.to]!;
      if (cursor.step) return;
    }
    for (const edge of chain) {
      if (edge.passes.at(-1) !== pass) edge.passes.push(pass);
    }
  };
  const entry = nodes[0];
  let pass = 1;
  let previous: { node: GraphNode; endedAt: string | null } | undefined;
  for (const step of steps) {
    const match =
      exact.get(step.name) ??
      prefixes.find((node) => step.name.startsWith(node.step?.slice(0, -1) ?? ""));
    if (match) {
      if (previous && previous.endedAt !== null && previous.endedAt <= step.startedAt) {
        recordPath(previous.node, nodes.indexOf(match), pass);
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
        current: false,
      });
    }
  }
  if (previous && detail?.run.status === "completed" && steps.at(-1)?.status === "completed") {
    recordPath(previous.node, undefined, pass);
  }
  return nodes.map((node) => ({
    ...node,
    agent: node.history.length
      ? node.history.some((step) => step.kind === "agent")
      : node.agent === true,
    current: active && node.history.some((step) => step.status === "running"),
  }));
}
