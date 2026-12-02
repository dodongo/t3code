export function mcpToolIdentity(raw: string | null, source: string | undefined) {
  if (raw !== null) {
    const prefixed = /^mcp__(.+?)__(.+)$/u.exec(raw);
    if (prefixed !== null) return { mcpServer: source ?? prefixed[1]!, mcpTool: prefixed[2]! };
    if (source !== undefined) {
      const dotted = /^[^.]+\.(.+)$/u.exec(raw);
      return { mcpServer: source, mcpTool: dotted?.[1] ?? raw };
    }
  }
  return { mcpServer: null, mcpTool: null };
}
