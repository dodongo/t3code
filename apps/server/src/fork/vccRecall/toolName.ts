export function mcpToolIdentity(raw: string | null, sourceKey: string | undefined) {
  const prefixed = /^mcp__(.+?)__(.+)$/u.exec(raw ?? "");
  if (prefixed !== null) {
    return { mcpServer: prefixed[1]!, mcpTool: prefixed[2]! };
  }
  const mcpServer = /^mcp:(.+)$/u.exec(sourceKey ?? "")?.[1] ?? null;
  const prefix = `${mcpServer}.`;
  const mcpTool =
    mcpServer !== null && raw?.startsWith(prefix) ? raw.slice(prefix.length) || null : null;
  return { mcpServer, mcpTool };
}
