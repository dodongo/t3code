import { defineRule, type ESTree } from "@oxlint/plugins";

const OWNERS = [
  "apps/server/src/mcp/delegationProfiles.ts",
  "apps/server/src/provider/acp/AntigravityAcpSupport.ts",
];
const MODEL_NAME = /(?:model|family|slug)$/iu;
const MESSAGE =
  "Join or split Antigravity model variants with antigravitySuffixedModel in delegationProfiles.ts, not by hand.";

function trailingName(node: ESTree.Node): string | undefined {
  if (node.type === "ChainExpression") return trailingName(node.expression);
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier")
    return node.property.name;
}

function isModelName(node: ESTree.Node): boolean {
  return MODEL_NAME.test(trailingName(node) ?? "");
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow joining or splitting model variant names outside the Antigravity model helpers.",
    },
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    if (OWNERS.some((owner) => filename.endsWith(owner))) return {};
    return {
      TemplateLiteral(node) {
        const [head, separator, tail] = node.quasis.map((quasi) => quasi.value.cooked);
        if (node.expressions.length !== 2 || head !== "" || separator !== "-" || tail !== "")
          return;
        if (node.expressions.some(isModelName)) context.report({ node, message: MESSAGE });
      },
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        if (callee.property.type !== "Identifier" || callee.property.name !== "lastIndexOf") return;
        const [argument] = node.arguments;
        if (argument?.type !== "Literal" || argument.value !== "-") return;
        if (isModelName(callee.object)) context.report({ node, message: MESSAGE });
      },
    };
  },
});
