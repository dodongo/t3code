import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

interface ClaudeCompactionLedger {
  compactions: number;
  readonly firstSeenAt: Map<string, number>;
  readonly copyCursorByMessageId: Map<string, string>;
}

function claudeRootFrameIds(message: SDKMessage): ReadonlyArray<string> {
  if (message.type === "assistant" && message.parent_tool_use_id === null) {
    return [`message:${message.message.id}`];
  }
  if (message.type === "user" && message.parent_tool_use_id === null) {
    const content = message.message.content;
    const kind =
      typeof message.tool_use_result === "object" &&
      message.tool_use_result !== null &&
      Reflect.get(message.tool_use_result, "detachedToolCall") === true
        ? "detached"
        : "result";
    return typeof content === "string"
      ? []
      : content.flatMap((block) =>
          block.type === "tool_result" ? [`${kind}:${block.tool_use_id}`] : [],
        );
  }
  return [];
}

function isClaudeCompactionKeptCopy(ledger: ClaudeCompactionLedger, message: SDKMessage): boolean {
  const ids = claudeRootFrameIds(message);
  const isCopy =
    ids.length > 0 &&
    ids.every((id) => (ledger.firstSeenAt.get(id) ?? ledger.compactions) < ledger.compactions);
  if (!isCopy) {
    for (const id of ids) {
      if (!ledger.firstSeenAt.has(id)) ledger.firstSeenAt.set(id, ledger.compactions);
    }
  }
  return isCopy;
}

export function makeClaudeCompactionLedger() {
  const ledgers = new Map<string, ClaudeCompactionLedger>();
  return {
    move(fromId: string, toId: string) {
      const ledger = ledgers.get(fromId);
      if (ledger === undefined) return;
      ledgers.delete(fromId);
      ledgers.set(toId, ledger);
    },
    copyCursor(nativeThreadId: string, messageId: string) {
      return ledgers.get(nativeThreadId)?.copyCursorByMessageId.get(messageId);
    },
    observe(nativeThreadId: string, message: SDKMessage) {
      const ledger = ledgers.get(nativeThreadId) ?? {
        compactions: 0,
        firstSeenAt: new Map(),
        copyCursorByMessageId: new Map(),
      };
      ledgers.set(nativeThreadId, ledger);
      if (message.type === "system" && message.subtype === "compact_boundary") {
        ledger.compactions += 1;
      } else if (isClaudeCompactionKeptCopy(ledger, message)) {
        if (message.type === "assistant") {
          ledger.copyCursorByMessageId.set(message.message.id, message.uuid);
        }
        return true;
      }
      return false;
    },
  };
}
