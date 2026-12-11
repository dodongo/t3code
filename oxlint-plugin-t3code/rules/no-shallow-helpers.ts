import { defineRule, type ESTree } from "@oxlint/plugins";

import { isTestFile } from "../utils.ts";

type Node = ESTree.Node;
type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

const MAX_LINES = 3;
const CLASS_MEMBERS = new Set(["MethodDefinition", "PropertyDefinition", "AccessorProperty"]);
const BRANCHES = new Set([
  "IfStatement",
  "ConditionalExpression",
  "LogicalExpression",
  "SwitchStatement",
]);
const LOOPS = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

function parentOf(node: Node): Node | undefined {
  return node.type === "Program" ? undefined : node.parent;
}

function enclosingFunction(node: Node): FunctionNode | undefined {
  for (let current = parentOf(node); current !== undefined; current = parentOf(current)) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression"
    ) {
      return current;
    }
  }
  return undefined;
}

function privateBinding(node: FunctionNode): ESTree.Node | undefined {
  if (node.type === "FunctionDeclaration") {
    return node.parent.type.startsWith("Export") ? undefined : node;
  }
  const { parent } = node;
  if (parent.type !== "VariableDeclarator" || parent.init !== node) return undefined;
  return parent.parent.parent?.type.startsWith("Export") === true ? undefined : parent;
}

function thisCallFromPrivateRef(ref: ESTree.PrivateIdentifier): ESTree.CallExpression | undefined {
  const member = ref.parent;
  if (member.type !== "MemberExpression" || member.computed || member.property !== ref) {
    return undefined;
  }
  const call = member.parent;
  return member.object.type === "ThisExpression" &&
    call.type === "CallExpression" &&
    call.callee === member
    ? call
    : undefined;
}

function singleUseName(call: ESTree.CallExpression): string | undefined {
  if (call.callee.type === "Identifier") return call.callee.name;
  return call.callee.type === "MemberExpression" &&
    call.callee.property.type === "PrivateIdentifier"
    ? `#${call.callee.property.name}`
    : undefined;
}

function isSmall(node: FunctionNode): boolean {
  const { body } = node;
  const statements = body?.type === "BlockStatement" ? body.body.length : 1;
  return statements <= 1 && node.loc.end.line - node.loc.start.line < MAX_LINES;
}

function isNamedThunkCandidate(node: FunctionNode, owner: FunctionNode | undefined): boolean {
  if (
    owner === undefined ||
    node.params.length > 0 ||
    owner.body?.type !== "BlockStatement" ||
    owner.body.body.length !== 2
  ) {
    return false;
  }
  return (
    node.type === "FunctionDeclaration" ||
    (node.parent.type === "VariableDeclarator" && node.parent.init === node)
  );
}

function secondStatementExpr(
  statement: ESTree.Statement | undefined,
): ESTree.Expression | null | undefined {
  let raw: ESTree.Expression | null | undefined;
  if (statement?.type === "ReturnStatement") raw = statement.argument;
  else if (statement?.type === "ExpressionStatement") raw = statement.expression;
  if (raw?.type === "AwaitExpression" || raw?.type === "YieldExpression") return raw.argument;
  return raw;
}

function isWholeBodyThunk(node: FunctionNode, call: ESTree.CallExpression): boolean {
  const owner = enclosingFunction(call);
  if (owner === undefined || node.params.length > 0 || enclosingFunction(node) !== owner) {
    return false;
  }
  if (node.async !== owner.async || node.generator !== owner.generator) return false;
  return (
    owner.body?.type === "BlockStatement" &&
    owner.body.body.length === 2 &&
    secondStatementExpr(owner.body.body[1]) === call
  );
}

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow single-caller shallow private helpers, private #methods, and zero-argument whole-body thunks.",
    },
  },
  create(context) {
    if (isTestFile(context.filename)) return {};
    const declaredPrivate = new WeakMap<ESTree.ClassBody, ReadonlySet<string>>();
    const privateUses = new WeakMap<
      ESTree.ClassBody,
      Map<string, Array<ESTree.PrivateIdentifier>>
    >();
    const classStack: Array<ESTree.ClassBody> = [];
    const fnStack: Array<FunctionNode> = [];
    const candidates: Array<FunctionNode> = [];
    const disqualified = new Set<Node>();
    const branches = new Map<Node, number>();
    const markBranch = () => {
      const owner = fnStack.at(-1);
      if (owner !== undefined) branches.set(owner, (branches.get(owner) ?? 0) + 1);
    };
    const markLoop = () => {
      const owner = fnStack.at(-1);
      if (owner !== undefined) disqualified.add(owner);
    };
    const visitor: Record<string, (node: Node) => void> = {};
    for (const type of BRANCHES) visitor[type] = markBranch;
    for (const type of LOOPS) visitor[type] = markLoop;
    const enterFn = (node: FunctionNode) => {
      const owner = fnStack.at(-1);
      if (owner !== undefined) disqualified.add(owner);
      fnStack.push(node);
      if (isSmall(node) || isNamedThunkCandidate(node, owner)) candidates.push(node);
    };
    const exitFn = () => {
      fnStack.pop();
    };
    const singleUseCall = (node: FunctionNode): ESTree.CallExpression | undefined => {
      if (
        node.type === "FunctionExpression" &&
        node.parent.type === "MethodDefinition" &&
        node.parent.value === node &&
        node.parent.kind === "method" &&
        node.parent.key.type === "PrivateIdentifier" &&
        node.parent.parent.type === "ClassBody"
      ) {
        const refs = privateUses.get(node.parent.parent)?.get(node.parent.key.name);
        const call =
          refs?.length === 1 && refs[0] !== undefined ? thisCallFromPrivateRef(refs[0]) : undefined;
        return call !== undefined && enclosingFunction(call) !== node ? call : undefined;
      }
      const binding = privateBinding(node);
      if (binding === undefined) return undefined;
      const references = context.sourceCode.getDeclaredVariables(binding)[0]?.references ?? [];
      const uses = references.filter((reference) => !reference.init);
      const identifier = uses.length === 1 ? uses[0]?.identifier : undefined;
      const call = identifier?.parent;
      if (call?.type !== "CallExpression" || call.callee !== identifier) return undefined;
      return enclosingFunction(call) === node ? undefined : call;
    };
    return {
      ...visitor,
      ClassBody(node) {
        const names = new Set<string>();
        for (const member of node.body) {
          if (
            CLASS_MEMBERS.has(member.type) &&
            "key" in member &&
            member.key.type === "PrivateIdentifier"
          ) {
            names.add(member.key.name);
          }
        }
        declaredPrivate.set(node, names);
        classStack.push(node);
      },
      "ClassBody:exit"() {
        classStack.pop();
      },
      PrivateIdentifier(node) {
        const { parent } = node;
        if (CLASS_MEMBERS.has(parent.type) && "key" in parent && parent.key === node) return;
        for (let i = classStack.length - 1; i >= 0; i--) {
          const current = classStack[i];
          if (current !== undefined && declaredPrivate.get(current)?.has(node.name)) {
            const byName =
              privateUses.get(current) ?? new Map<string, Array<ESTree.PrivateIdentifier>>();
            const list = byName.get(node.name) ?? [];
            list.push(node);
            byName.set(node.name, list);
            privateUses.set(current, byName);
            return;
          }
        }
      },
      FunctionDeclaration: enterFn,
      "FunctionDeclaration:exit": exitFn,
      FunctionExpression: enterFn,
      "FunctionExpression:exit": exitFn,
      ArrowFunctionExpression: enterFn,
      "ArrowFunctionExpression:exit": exitFn,
      "Program:exit"() {
        for (const node of candidates) {
          const shallow =
            isSmall(node) && !disqualified.has(node) && (branches.get(node) ?? 0) <= 1;
          const call = singleUseCall(node);
          const name = call === undefined ? undefined : singleUseName(call);
          if (name === undefined) continue;
          if (shallow) {
            context.report({
              node,
              message: `\`${name}\` is a shallow helper with one caller: its interface hides about as much as it costs. Inline it at its call site.`,
            });
          } else if (call !== undefined && isWholeBodyThunk(node, call)) {
            context.report({
              node,
              message: `\`${name}\` is a zero-argument nested thunk wrapping its enclosing function's body. Inline it instead of splitting control flow into a thunk.`,
            });
          }
        }
      },
    };
  },
});
