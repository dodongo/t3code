import type { Options as ClaudeQueryOptions } from "@anthropic-ai/claude-agent-sdk";

export const CLAUDE_T3_MCP_SERVER = "t3-code";

export function claudeMcpEnvironment(
  mcpServers: ClaudeQueryOptions["mcpServers"],
): Record<string, string> {
  const server = mcpServers?.[CLAUDE_T3_MCP_SERVER];
  if (server?.type !== "http") return {};
  const authorization = server.headers?.Authorization;
  if (authorization === undefined) return {};
  return {
    T3_CODEMODE_BACKGROUND: "automatic",
    T3_MCP_URL: server.url,
    T3_MCP_BEARER_TOKEN: authorization.replace(/^Bearer /i, ""),
  };
}
