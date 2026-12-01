import type * as SchemaAST from "effect/SchemaAST";
import type { Schema } from "effect";
import { RpcSchema, type Rpc } from "effect/rpc";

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
) {
  const nodes: WireNode[] = [];
  const ids = new Map<SchemaAST.AST, number>();
  const roots: Record<string, number> = {};
  const encoded = (ast: SchemaAST.AST): SchemaAST.AST => {
    const last = ast.encoding?.at(-1);
    return last ? encoded(last.to) : ast;
  };
  const visit = (raw: SchemaAST.AST): number => {
    const ast = encoded(raw);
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
        node.children = [...ast.elements, ...ast.rest].map(visit);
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
        node.children = ast.typeParameters.map(visit);
        break;
      case "TemplateLiteral":
        node.children = ast.parts.map(visit);
        break;
      case "Enum":
        node.value = JSON.stringify(ast.enums);
        break;
    }
    return id;
  };
  for (const [name, schema] of Object.entries(schemas)) roots[name] = visit(schema.ast);
  for (const [name, rpc] of requests) {
    roots[`${name} request`] = visit(rpc.payloadSchema.ast);
    roots[`${name} error`] = visit(rpc.errorSchema.ast);
    if (RpcSchema.isStreamSchema(rpc.successSchema)) {
      roots[`${name} stream item`] = visit(rpc.successSchema.success.ast);
      roots[`${name} stream error`] = visit(rpc.successSchema.error.ast);
    } else {
      roots[`${name} response`] = visit(rpc.successSchema.ast);
    }
  }
  return { methods, roots, nodes };
}
