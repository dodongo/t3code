import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

type SystemNotice = Extract<OrchestrationV2TurnItem, { type: "system_notice" }>;

const keptTail =
  /^session-compact: kept ~\d+(?:\.\dk)? tok tail \(mid-turn cut, (?:no user anchor|oversized tail)\), summarized \d+\.$/;
const keptTurns =
  /^session-compact: kept \d+\/\d+ turns, ~\d+(?:\.\dk)? tok \(summarized \d+(?:, smart-keep)?\)\.$/;

export function normalizeSystemNotice(notice: SystemNotice): SystemNotice {
  if (notice.level !== undefined || notice.status !== "completed" || notice.mcpSignIn)
    return notice;
  return keptTail.test(notice.message) || keptTurns.test(notice.message)
    ? { ...notice, level: "info" }
    : notice;
}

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
