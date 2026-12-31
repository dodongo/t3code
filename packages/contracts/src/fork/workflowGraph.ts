import * as Schema from "effect/Schema";

import { isNonBlank } from "../baseSchemas.ts";

const Text = Schema.String.check(Schema.isMaxLength(256), isNonBlank);
const Step = Text.check(
  Schema.makeFilter(
    (value: string) => {
      const star = value.indexOf("*");
      return star === -1 || (star === value.length - 1 && value.slice(0, star).trim().length > 0);
    },
    { expected: "an exact step name or a nonblank prefix followed by *" },
  ),
);
const Edge = Schema.Struct({ to: Text, label: Schema.optionalKey(Text) });
const Node = Schema.Struct({
  id: Text,
  label: Text,
  step: Schema.optionalKey(Step),
  agent: Schema.optionalKey(Schema.Boolean),
  next: Schema.optionalKey(Schema.Array(Edge).check(Schema.isMaxLength(32))),
});

export const WorkflowGraph = Schema.Struct({
  triggeredBy: Schema.optionalKey(Text),
  nodes: Schema.Array(Node).check(Schema.isMinLength(1), Schema.isMaxLength(128)),
}).check(
  Schema.makeFilter(({ nodes }) => {
    const ids = new Set(nodes.map(({ id }) => id));
    if (ids.size !== nodes.length) return "Graph node IDs must be unique";
    const patterns = new Set<string>();
    for (const node of nodes) {
      if (node.step) {
        if (patterns.has(node.step)) return "Graph step patterns must be unique";
        patterns.add(node.step);
      }
      const edges = new Set<string>();
      for (const edge of node.next ?? []) {
        const key = JSON.stringify([edge.to, edge.label]);
        if (edges.has(key)) return "Graph edges must be unique";
        edges.add(key);
        if (!ids.has(edge.to))
          return `Graph edge from ${node.id} points to unknown node ${edge.to}`;
      }
    }
    return undefined;
  }),
);
export type WorkflowGraph = typeof WorkflowGraph.Type;
