import { defineRule } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { getPropertyName, unwrapExpression } from "../utils.ts";

const DEVICE_TOOLS_FILE = "packages/device/src/tools.ts";
const MESSAGE = `Define device MCP tools only in ${DEVICE_TOOLS_FILE}, so T3 Code and every other server serve the one contract its tests check against upstream.`;

const startsDeviceToolName = (node: unknown) =>
  Option.exists(unwrapExpression(node), (expression) => {
    if (expression.type === "Literal") {
      return typeof expression.value === "string" && expression.value.startsWith("device_");
    }
    if (expression.type === "TemplateLiteral") {
      return expression.quasis[0]?.value.cooked?.startsWith("device_") === true;
    }
    return false;
  });

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: `Disallow defining device MCP tools outside ${DEVICE_TOOLS_FILE}.`,
    },
  },
  create(context) {
    if (context.filename.replaceAll("\\", "/").endsWith(`/${DEVICE_TOOLS_FILE}`)) return {};
    return {
      CallExpression(node) {
        const callee = unwrapExpression(node.callee);
        if (Option.isNone(callee) || callee.value.type !== "MemberExpression") return;
        const method = Option.getOrUndefined(getPropertyName(callee.value.property));
        if (method !== "make" && method !== "dynamic") return;
        if (startsDeviceToolName(node.arguments[0])) context.report({ node, message: MESSAGE });
      },
    };
  },
});
