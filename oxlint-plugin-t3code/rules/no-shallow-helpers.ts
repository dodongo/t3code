import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins";

type Node = ESTree.Node;
type FunctionNode = ESTree.Function | ESTree.ArrowFunctionExpression;

const TEST_FILE =
  /(?:\.(?:test|spec|testkit)\.[cm]?[jt]sx?$|(?:^|\/)(?:test|tests|testkit|testing|fixtures|integration)\/)/u;
const MAX_LINES = 3;
const FUNCTIONS = new Set(["ArrowFunctionExpression", "FunctionDeclaration", "FunctionExpression"]);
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

function isFunction(node: Node): node is FunctionNode {
  return FUNCTIONS.has(node.type);
}

function enclosingFunction(node: Node): FunctionNode | undefined {
  let current = parentOf(node);
  while (current !== undefined && !isFunction(current)) current = parentOf(current);
  return current;
}

function isSmall(node: FunctionNode): boolean {
  const { body } = node;
  const statements = body?.type === "BlockStatement" ? body.body.length : 1;
  return statements <= 1 && node.loc.end.line - node.loc.start.line < MAX_LINES;
}

function privateBinding(node: FunctionNode): Node | undefined {
  if (node.type === "FunctionDeclaration") {
    return node.parent.type.startsWith("Export") ? undefined : node;
  }
  const { parent } = node;
  if (parent.type !== "VariableDeclarator" || parent.init !== node) return undefined;
  return parent.parent.parent?.type.startsWith("Export") === true ? undefined : parent;
}

function onlyUse(sourceCode: SourceCode, binding: Node): Node | undefined {
  const references = sourceCode.getDeclaredVariables(binding)[0]?.references ?? [];
  const uses = references.filter((reference) => !reference.init);
  return uses.length === 1 ? uses[0]?.identifier : undefined;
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
  if (
    call.callee.type === "MemberExpression" &&
    call.callee.property.type === "PrivateIdentifier"
  ) {
    return `#${call.callee.property.name}`;
  }
  return undefined;
}

function isWholeBodyThunk(node: FunctionNode, call: ESTree.CallExpression): boolean {
  const owner = enclosingFunction(call);
  if (owner === undefined || node.params.length > 0 || enclosingFunction(node) !== owner) {
    return false;
  }
  if (node.async !== owner.async || node.generator !== owner.generator) return false;
  if (owner.body?.type !== "BlockStatement" || owner.body.body.length !== 2) return false;
  const second = owner.body.body[1];
  const expr =
    second?.type === "ReturnStatement"
      ? second.argument
      : second?.type === "ExpressionStatement"
        ? second.expression
        : undefined;
  return expr === call;
}

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Disallow shallow single-caller private helpers, single-caller private #methods, and whole-body zero-arg nested thunks.",
    },
  },
  create(context) {
    if (TEST_FILE.test(context.filename)) return {};
    const declaredPrivate = new WeakMap<ESTree.ClassBody, ReadonlySet<string>>();
    const privateUses = new WeakMap<
      ESTree.ClassBody,
      Map<string, Array<ESTree.PrivateIdentifier>>
    >();
    const candidates: Array<FunctionNode> = [];
    const disqualified = new Set<Node>();
    const branches = new Map<Node, number>();
    const mark = (node: Node) => {
      const owner = enclosingFunction(node);
      if (owner === undefined) return;
      if (LOOPS.has(node.type) || isFunction(node)) disqualified.add(owner);
      else branches.set(owner, (branches.get(owner) ?? 0) + 1);
    };
    const visitor: Record<string, (node: Node) => void> = {};
    for (const type of [...BRANCHES, ...LOOPS]) visitor[type] = mark;
    const candidate = (node: FunctionNode) => {
      mark(node);
      if (isSmall(node) || (node.params.length === 0 && enclosingFunction(node) !== undefined)) {
        candidates.push(node);
      }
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
      const identifier = binding === undefined ? undefined : onlyUse(context.sourceCode, binding);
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
      },
      PrivateIdentifier(node) {
        const { parent } = node;
        if (CLASS_MEMBERS.has(parent.type) && "key" in parent && parent.key === node) return;
        for (let current = parentOf(node); current !== undefined; current = parentOf(current)) {
          if (current.type === "ClassBody" && declaredPrivate.get(current)?.has(node.name)) {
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
      FunctionDeclaration: candidate,
      FunctionExpression: candidate,
      ArrowFunctionExpression: candidate,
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
