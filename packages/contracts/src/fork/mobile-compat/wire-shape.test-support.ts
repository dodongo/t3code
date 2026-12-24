import type * as SchemaAST from "effect/SchemaAST";
import * as Schema from "effect/Schema";
import * as RpcSchema from "effect/rpc/RpcSchema";
import type * as Rpc from "effect/rpc/Rpc";

export const optInCompactCodecRoots = new Set([
  "orchestrationV2.OrchestrationV2ArchivedShellSnapshot",
  "orchestrationV2.OrchestrationV2OlderSettledThreadsPage",
  "orchestrationV2.OrchestrationV2ShellStreamItem",
  "orchestrationV2.OrchestrationV2ThreadFamily",
  "orchestration.getArchivedShellSnapshot response",
  "orchestration.getOlderSettledThreads response",
  "orchestration.getThreadFamily response",
  "orchestration.subscribeShell stream item",
  "server.updateSettings response",
]);

export type WireNode = {
  kind: string;
  optional?: true;
  value?: string;
  fields?: Readonly<Record<string, number>>;
  children?: readonly number[];
};

export function wireShape(
  methods: Readonly<Record<string, string>>,
  requests: ReadonlyMap<
    string,
    Pick<Rpc.AnyWithProps, "payloadSchema" | "successSchema" | "errorSchema">
  >,
  schemas: Readonly<Record<string, Schema.Constraint>>,
  jsonResponseRoots?: ReadonlySet<string>,
) {
  const nodes: WireNode[] = [];
  const ids = new Map<SchemaAST.AST, number>();
  const roots: Record<string, number> = {};
  const encoded = (ast: SchemaAST.AST): SchemaAST.AST => {
    const last = ast.encoding?.at(-1);
    return last ? encoded(last.to) : ast;
  };
  const visit = (raw: SchemaAST.AST, legacyCompactCodec = false): number => {
    const wire = encoded(raw);
    const ast = legacyCompactCodec && wire._tag === "Declaration" ? raw : wire;
    const existing = ids.get(ast);
    if (existing !== undefined) return existing;
    const id = nodes.length;
    ids.set(ast, id);
    const node: WireNode = { kind: ast._tag };
    nodes.push(node);
    if (ast.context?.isOptional) node.optional = true;
    switch (ast._tag) {
      case "Literal":
        node.value = String(ast.literal);
        node.kind += `:${typeof ast.literal}`;
        break;
      case "Objects":
        node.fields = Object.fromEntries(
          ast.propertySignatures.map(({ name, type }) => [String(name), visit(type)]),
        );
        node.children = ast.indexSignatures.flatMap(({ parameter, type }) => [
          visit(parameter),
          visit(type),
        ]);
        break;
      case "Arrays":
        node.value = String(ast.elements.length);
        node.children = [...ast.elements, ...ast.rest].map((child) => visit(child));
        break;
      case "Union":
        node.children = ast.types.flatMap(function flatten(member): number[] {
          const branch = encoded(member);
          return branch._tag === "Union" && !branch.context?.isOptional
            ? branch.types.flatMap(flatten)
            : [visit(branch)];
        });
        break;
      case "Suspend":
        node.children = [visit(ast.thunk())];
        break;
      case "Declaration":
        node.value = String(ast.annotations?.identifier ?? ast.annotations?.expected ?? "");
        node.children = ast.typeParameters.map((child) => visit(child));
        break;
      case "TemplateLiteral":
        node.children = ast.parts.map((child) => visit(child));
        break;
      case "Enum":
        node.value = JSON.stringify(ast.enums);
        break;
    }
    return id;
  };
  const addRoot = (name: string, schema: Schema.Constraint) => {
    if (jsonResponseRoots !== undefined && !jsonResponseRoots.has(name)) return;
    roots[name] =
      jsonResponseRoots === undefined
        ? visit(schema.ast)
        : visit(Schema.toCodecJson(schema).ast, true);
  };
  for (const [name, schema] of Object.entries(schemas)) addRoot(name, schema);
  for (const [name, rpc] of requests) {
    addRoot(`${name} request`, rpc.payloadSchema);
    addRoot(`${name} error`, rpc.errorSchema);
    if (RpcSchema.isStreamSchema(rpc.successSchema)) {
      addRoot(`${name} stream item`, rpc.successSchema.success);
      addRoot(`${name} stream error`, rpc.successSchema.error);
    } else {
      addRoot(`${name} response`, rpc.successSchema);
    }
  }
  return { methods, roots, nodes };
}
