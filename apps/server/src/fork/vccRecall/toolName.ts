export function mcpToolIdentity(raw: string | null, sourceKey: string | undefined) {
  const server = /^mcp:(.+)$/u.exec(sourceKey ?? "")?.[1];
  const prefixed = /^mcp__(.+?)__(.+)$/u.exec(raw ?? "");
  const mcpServer = server ?? prefixed?.[1] ?? null;
  if (prefixed !== null && prefixed[1] === mcpServer) {
    return { mcpServer, mcpTool: prefixed[2]! };
  }
  const prefix = `${mcpServer}.`;
  const mcpTool =
    mcpServer !== null && raw?.startsWith(prefix) ? raw.slice(prefix.length) || null : null;
  return { mcpServer, mcpTool };
}
