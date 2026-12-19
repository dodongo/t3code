import type { McpToolExposureMode } from "./mcpSession.ts";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). When a configured local profile fits, delegate with \`acp-mcp-call delegate_task '{"task":"...","profile":"...","mode":"async","clientRequestId":"..."}'\`. Without a profile, choose a provider and model from the catalog in \`target\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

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

const T3_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/;
// buildRuntimeInstructions' block always opens with this and is always the prompt's last block.
const T3_RUNTIME_INSTRUCTIONS =
  /^\s*<runtime_info>In case you're asked: you are running in T3 Code/;

/** Whether text opens like T3's prompt envelope, before its end has been seen. */
export function startsWithT3PromptInstructions(text: string): boolean {
  return /^<t3_code(?:_orchestration)?_instructions>/.test(text);
}

/** Unwraps T3's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripT3PromptInstructions(text: string): string {
  if (T3_RUNTIME_INSTRUCTIONS.test(text)) return "";
  const match = T3_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text);
  if (match === null) return text;
  return match[1] ?? match[2] ?? "";
}
