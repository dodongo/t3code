import type { SDKAPIRetryMessage } from "@anthropic-ai/claude-agent-sdk";

export function claudeApiRetryErrorName(message: SDKAPIRetryMessage): string {
  return message.error !== "unknown"
    ? message.error.replaceAll("_", " ")
    : message.error_status === null
      ? "request failed without a response"
      : `request failed (HTTP ${Math.trunc(message.error_status)})`;
}
