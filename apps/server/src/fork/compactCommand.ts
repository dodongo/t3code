import type { ProviderInstanceId, OrchestrationV2ConversationMessage } from "@t3tools/contracts";

export function compactCommandError(
  instanceId: ProviderInstanceId,
  message: Pick<OrchestrationV2ConversationMessage, "text" | "attachments">,
): Error | undefined {
  if (instanceId !== "codex-stack" && instanceId !== "claudeAgent") return undefined;
  const text = message.text.trim();
  if (!/^\/compact(?:\s|$)/i.test(text)) return undefined;
  if (message.attachments.length > 0)
    return new Error("Send attachments separately after /compact.");
  if (text.toLowerCase() === "/compact") return undefined;
  if (instanceId === "codex-stack") {
    return new Error(
      "Codex Stack accepts /compact without arguments. Send any follow-up separately after compaction.",
    );
  }
  if (!/^\/compact +keep:\d+$/.test(text)) {
    return new Error(
      "Claude accepts /compact or /compact keep:N. Send any follow-up separately after compaction.",
    );
  }
  return undefined;
}
