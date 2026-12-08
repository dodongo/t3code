import type { McpToolExposureMode } from "./mcpSession.ts";

const T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). When a configured local profile fits, delegate with \`acp-mcp-call delegate_task '{"task":"...","profile":"...","mode":"async","clientRequestId":"..."}'\`. To override its model or thinking, set only \`target.model\` with a vendor-qualified catalog model and \`target.thinking\`. Without a profile, choose a provider and model from the catalog in \`target\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

export interface T3AcpInstructionState {
  readonly hasT3Mcp: boolean;
  readonly toolExposure?: McpToolExposureMode;
}

/** ACP lacks system/developer fields; inject the MCP fallback on the first prompt and when the T3 tools appear. */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly omitFallback?: boolean;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
}): string {
  // Native slash commands must remain at the start of the prompt.
  if (input.prompt.trimStart().startsWith("/")) return input.prompt;
  if (!input.state.hasT3Mcp) return input.prompt;
  const instructions = [
    ...(input.state.toolExposure === "deferred-proxy" &&
    (!input.previousState?.hasT3Mcp || input.previousState.toolExposure !== "deferred-proxy")
      ? [
          "Deferred T3 tools: call tool_search to find tools not listed directly and get their schemas. Run them with tool_call({ name, arguments }).",
        ]
      : []),
    ...(!input.omitFallback && !input.previousState?.hasT3Mcp
      ? [T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS]
      : []),
  ];
  if (instructions.length === 0) return input.prompt;
  return `<t3_code_instructions>\n${instructions.join("\n")}\n</t3_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}
