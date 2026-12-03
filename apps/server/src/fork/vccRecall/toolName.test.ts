import { expect, it } from "@effect/vitest";
import { mcpToolIdentity } from "./toolName.ts";

it.each([
  ["mcp__codemode__codemode", "mcp:codemode", "codemode", "codemode"],
  ["mcp__codemode__codemode", undefined, "codemode", "codemode"],
  ["codemode.codemode", "mcp:codemode", "codemode", "codemode"],
  ["codemode.codemode_background", "mcp:codemode", "codemode", "codemode_background"],
  ["codemode.codemode", undefined, null, null],
  ["Run mcp_codemode_codemode", undefined, null, null],
  ["Run mcp_codemode_codemode_background", undefined, null, null],
  ["codemode", undefined, null, null],
  ["Read", undefined, null, null],
  ["read", undefined, null, null],
  ["TaskStop", undefined, null, null],
  ["ToolSearch", undefined, null, null],
  ["Skill", undefined, null, null],
  [null, undefined, null, null],
  ["cua_repl.js", "native:computer-use", null, null],
  ["other.codemode", "mcp:codemode", "codemode", null],
  ["mcp__other__read", "mcp:codemode", "other", "read"],
  ["mcp__claude_ai_Linear__list_issues", "mcp:Linear", "claude_ai_Linear", "list_issues"],
  ["codemode", "mcp:codemode", "codemode", null],
] as const)("mcpToolIdentity: identifies %s with source %s", (raw, source, mcpServer, mcpTool) => {
  expect(mcpToolIdentity(raw, source)).toEqual({ mcpServer, mcpTool });
});
