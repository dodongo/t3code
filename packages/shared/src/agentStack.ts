export const AGENT_STACK_IDENTITIES = [
  ["codex-stack", "codex", "Codex Stack"],
  ["claudeAgent", "claudeAgent", "Claude Code"],
  ["antigravity", "antigravity", "Antigravity"],
  ["pi", "pi", "Pi"],
] as const;

export function isAgentStackDriver(driver: string): boolean {
  return AGENT_STACK_IDENTITIES.some(([, kind]) => kind === driver);
}
