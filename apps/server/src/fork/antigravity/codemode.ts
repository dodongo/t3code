import { acpToolCallIsBackground } from "@t3tools/provider-acp/server/adapter";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import * as Predicate from "effect/Predicate";

export function antigravityCodemodeWakeLabel(tool: AcpToolCallState): string | undefined {
  const id = /^dotfiles-background:(codemode-[a-zA-Z0-9_-]+)$/.exec(tool.toolCallId)?.[1];
  if (id === undefined || !acpToolCallIsBackground(tool)) return undefined;
  const input = tool.data.rawInput;
  if (!Predicate.isObject(input) || typeof input.toolSummary !== "string") return id;
  const summary = input.toolSummary.trim();
  const code = typeof input.code === "string" ? input.code.trim() : undefined;
  return summary && !(code && summary.includes(code)) ? summary : id;
}
