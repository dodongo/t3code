import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, isTestFile, unwrapExpression } from "../utils.ts";

const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionDeclaration", "FunctionExpression"]);
const ESCAPES = new Set(["ReturnStatement", "ArrowFunctionExpression", "ExportDefaultDeclaration"]);
const BOUND_MEMBERS = new Set(["delete", "clear"]);
const SIZE_COMPARISONS = new Set(["<", "<=", ">", ">=", "===", "!=="]);

type Kind = "Map" | "Set";

interface CollectionState {
  readonly node: ESTree.VariableDeclarator;
  readonly name: string;
  readonly kind: Kind;
  grown: boolean;
  bounded: boolean;
}

const GROW_METHOD: Record<Kind, string> = { Map: "set", Set: "add" };

function parentOf(node: ESTree.Node): ESTree.Node | undefined {
  return node.type === "Program" ? undefined : node.parent;
}

function enclosingFunction(node: ESTree.Node): ESTree.Node | undefined {
  let current = parentOf(node);
  while (current !== undefined && !FUNCTIONS.has(current.type)) current = parentOf(current);
  return current;
}

function collectionKind(node: ESTree.Node | null | undefined): Kind | undefined {
  const expr = unwrapExpression(node);
  if (Option.isNone(expr)) return undefined;
  if (expr.value.type !== "NewExpression" || expr.value.callee.type !== "Identifier") {
    return undefined;
  }
  return expr.value.callee.name === "Map" || expr.value.callee.name === "Set"
    ? expr.value.callee.name
    : undefined;
}

function recordUse(refNode: ESTree.Node, state: CollectionState): void {
  const parent = parentOf(refNode);
  if (parent === undefined) return;
  if (ESCAPES.has(parent.type)) {
    state.bounded = true;
    return;
  }
  if (parent.type !== "MemberExpression" || parent.object !== refNode) return;
  const prop = getPropertyName(parent.property);
  if (Option.isNone(prop)) return;
  if (BOUND_MEMBERS.has(prop.value)) {
    state.bounded = true;
    return;
  }
  const outer = parent.parent;
  if (
    prop.value === "size" &&
    outer.type === "BinaryExpression" &&
    SIZE_COMPARISONS.has(outer.operator)
  ) {
    state.bounded = true;
    return;
  }
  if (
    prop.value === GROW_METHOD[state.kind] &&
    outer.type === "CallExpression" &&
    outer.callee === parent &&
    enclosingFunction(outer) !== undefined
  ) {
    state.grown = true;
  }
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow module-scope Map/Set collections that grow at runtime without any delete, clear, or size-cap guard.",
    },
  },
  create(context) {
    if (isTestFile(context.filename)) return {};
    const collections: Array<CollectionState> = [];
    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier" || node.parent.parent?.type !== "Program") return;
        const kind = collectionKind(node.init);
        if (kind !== undefined) {
          collections.push({ node, name: node.id.name, kind, grown: false, bounded: false });
        }
      },
      "Program:exit"() {
        for (const state of collections) {
          const references =
            context.sourceCode.getDeclaredVariables(state.node)[0]?.references ?? [];
          for (const ref of references) {
            if (!ref.init) recordUse(ref.identifier, state);
          }
          if (state.grown && !state.bounded) {
            context.report({
              node: state.node,
              message: `\`${state.name}\` grows at runtime without any \`.delete()\`, \`.clear()\`, or \`.size\` cap. Bound or prune it to prevent retained-memory growth.`,
            });
          }
        }
      },
    };
  },
});
