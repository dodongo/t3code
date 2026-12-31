import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { normalizeSearchText } from "@t3tools/shared/searchRanking";
import * as Hex from "effect/encoding/Hex";
import { mSource, msg } from "gt-react";
import { DraftId } from "../composerDraftStore";
import type { MessageResolver } from "../i18n/messages";

export { cn } from "./cn";
export { isMacPlatform, normalizeSearchText };

export function isWindowsPlatform(platform: string): boolean {
  return /^win(dows)?/i.test(platform);
}

export function getLocalFileManagerName(
  platform: string,
  resolve: MessageResolver = mSource,
): string {
  if (isMacPlatform(platform)) {
    return "Finder";
  }
  if (isWindowsPlatform(platform)) {
    return resolve(msg({ context: "the Windows file manager app" })`File Explorer`);
  }
  return resolve(msg({ context: "the Linux file manager app" })`Files`);
}

export function randomUUID(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const newProjectId = (): ProjectId => ProjectId.make(randomUUID());

export const newThreadId = (): ThreadId => ThreadId.make(randomUUID());

export const newDraftId = (): DraftId => DraftId.make(randomUUID());

export const newMessageId = (): MessageId => MessageId.make(randomUUID());
