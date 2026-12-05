import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const DEVICE_TOOLS_FILE = "packages/device/src/tools.ts";
const HOST_TOOL_FILE = "packages/device/src/DeviceConfigureTool.ts";
const HOST_TOOL = "device_configure";
const MESSAGE = `Define device MCP tools only in ${DEVICE_TOOLS_FILE}, so T3 Code and every other server serve the one contract its tests check against upstream. Only the host-only ${HOST_TOOL} lives in ${HOST_TOOL_FILE}.`;

const isFile = (filename: string, path: string) =>
  filename === path || filename.endsWith(`/${path}`);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: `Disallow defining device MCP tools outside ${DEVICE_TOOLS_FILE}.`,
    },
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const inToolsFile = isFile(filename, DEVICE_TOOLS_FILE);
    const inHostToolFile = isFile(filename, HOST_TOOL_FILE);
    const allowed = (name: string) =>
      name === HOST_TOOL ? inHostToolFile : inToolsFile || !name.startsWith("device_");

    const variableOf = (
      identifier: Parameters<typeof context.sourceCode.getScope>[0] & { readonly name: string },
    ) => {
      let scope = context.sourceCode.getScope(identifier);
      while (true) {
        const variable = scope.set.get(identifier.name);
        if (variable !== undefined || scope.upper === null) return variable;
        scope = scope.upper;
      }
    };

    const staticName = (
      node: unknown,
      seen: ReadonlySet<string> = new Set(),
    ): Option.Option<string> =>
      Option.flatMap(unwrapExpression(node), (expression) => {
        if (expression.type === "Literal" && typeof expression.value === "string") {
          return Option.some(expression.value);
        }
        if (expression.type === "TemplateLiteral" && expression.expressions.length === 0) {
          return Option.fromNullishOr(expression.quasis[0]?.value.cooked);
        }
        if (expression.type !== "Identifier" || seen.has(expression.name)) return Option.none();
        const def = variableOf(expression)?.defs[0];
        return def?.type === "Variable" &&
          def.parent?.type === "VariableDeclaration" &&
          def.parent.kind === "const" &&
          def.node.type === "VariableDeclarator"
          ? staticName(def.node.init, new Set([...seen, expression.name]))
          : Option.none();
      });

    const importOf = (identifier: ESTree.IdentifierReference) => {
      const def = variableOf(identifier)?.defs[0];
      return def?.type === "ImportBinding" && def.parent?.type === "ImportDeclaration"
        ? { specifier: def.node, source: def.parent.source.value }
        : undefined;
    };

    const isToolModule = (node: ESTree.Expression): boolean => {
      if (node.type === "Identifier") {
        const binding = importOf(node);
        if (binding === undefined) return false;
        if (binding.specifier.type === "ImportNamespaceSpecifier") {
          return binding.source === "effect/ai/Tool";
        }
        return (
          binding.specifier.type === "ImportSpecifier" &&
          binding.source === "effect/ai" &&
          Option.getOrUndefined(getPropertyName(binding.specifier.imported)) === "Tool"
        );
      }
      if (node.type !== "MemberExpression" || node.object.type !== "Identifier") return false;
      const binding = importOf(node.object);
      return (
        binding?.specifier.type === "ImportNamespaceSpecifier" &&
        binding.source === "effect/ai" &&
        Option.getOrUndefined(getPropertyName(node.property)) === "Tool"
      );
    };

    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return;
        const method = Option.getOrUndefined(getPropertyName(callee.value.property));
        if (method !== "make" && method !== "dynamic") return;
        if (!isToolModule(callee.value.object)) return;
        if (Option.exists(staticName(node.arguments[0]), (name) => !allowed(name))) {
          context.report({ node, message: MESSAGE });
        }
      },
    };
  },
});
