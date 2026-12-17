import {
  type DelegationSettings,
  idleCompactionOf,
  type MessageId,
  type ThreadId,
  type OrchestrationV2TurnItem,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { buildDelegatedFirstMessage, renderInheritedText } from "../../mcp/delegatedContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { timeLimitNotice } from "../DelegatedTaskTimeLimitReactor.ts";

export const verifyDelegationUserWords = Effect.fnUntraced(function* (
  callerThreadId: ThreadId,
  userWords: ReadonlyArray<string>,
  threadManagementFailure: (error: unknown) => OrchestratorMcpFailure,
) {
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const pending = new Map(
    userWords.map((quote, index) => {
      const words = quote.trim().split(/\s+/u);
      return [
        index,
        new RegExp(
          words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("\\s+"),
          "u",
        ),
      ] as const;
    }),
  );
  const verbatim: string[] = [];
  const work = new Map<ThreadId, Map<number, number>>();
  const visited = new Map<ThreadId, Map<number, number>>();
  const enqueue = (threadId: ThreadId, index: number, until: number) => {
    const seen = visited.get(threadId) ?? new Map<number, number>();
    if ((seen.get(index) ?? -Infinity) >= until) return;
    seen.set(index, until);
    visited.set(threadId, seen);
    const through = work.get(threadId) ?? new Map<number, number>();
    through.set(index, until);
    work.set(threadId, through);
  };
  for (const index of pending.keys()) enqueue(callerThreadId, index, Infinity);
  for (const [threadId, through] of work) {
    work.delete(threadId);
    for (const index of through.keys()) if (!pending.has(index)) through.delete(index);
    if (through.size === 0) continue;
    const { thread } = yield* threadManagement
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(threadManagementFailure));
    if (threadId !== callerThreadId && thread.lineage.relationshipToParent === "subagent") continue;
    const hasLaunch =
      thread.delegatedFrom != null ||
      (thread.createdBy === "agent" &&
        thread.creationSource === "mcp" &&
        thread.lineage.relationshipToParent === null &&
        thread.forkedFrom === null);
    let beforePosition = Number.POSITIVE_INFINITY;
    while (through.size > 0) {
      const page = yield* threadManagement
        .getTimelinePage(threadId, { beforePosition, view: "delegation", limit: 100 })
        .pipe(Effect.mapError(threadManagementFailure));
      const first = page.items[0];
      if (first === undefined) break;
      const userRows = page.items.flatMap(({ item, sourceThreadId }) =>
        item.type === "user_message" ? [{ messageId: item.messageId, sourceThreadId }] : [],
      );
      const launchRow = hasLaunch && !page.hasEarlier ? userRows[0] : undefined;
      const idsBySource = new Map<ThreadId, MessageId[]>();
      for (const { messageId, sourceThreadId } of userRows) {
        const ids = idsBySource.get(sourceThreadId) ?? [];
        ids.push(messageId);
        idsBySource.set(sourceThreadId, ids);
      }
      const messagesBySource = new Map(
        yield* Effect.forEach(idsBySource, ([source, ids]) =>
          threadManagement.getMessagesById(source, ids).pipe(
            Effect.map((messages) => [source, messages] as const),
            Effect.mapError(threadManagementFailure),
          ),
        ),
      );
      for (const row of userRows.reverse()) {
        const { messageId, sourceThreadId } = row;
        const message = messagesBySource.get(sourceThreadId)?.get(messageId);
        if (
          message?.role !== "user" ||
          message.notification !== undefined ||
          message.delegatedCompletion !== undefined ||
          message.creationSource === "server"
        )
          continue;
        const human = message.createdBy === "user";
        const sender = message.senderThreadId;
        const send = /^message:mcp:[^:]*:thread-send:/u.test(message.id);
        const launch = row === launchRow && !send;
        const externalLaunch = launch && sender === undefined;
        const parent =
          thread.lineage.relationshipToParent === "subagent" &&
          sender === thread.lineage.parentThreadId;
        const peer =
          send && thread.lineage.relationshipToParent === null && thread.delegatedFrom == null;
        if (
          !human &&
          (message.createdBy !== "agent" ||
            message.creationSource !== "mcp" ||
            sourceThreadId !== threadId ||
            (!launch && !parent && !peer))
        )
          continue;
        const sources = human
          ? [
              message.text,
              ...collectAssistantCitations(message.text).flatMap(({ citation }) =>
                citation.comment === undefined ? [] : [citation.comment],
              ),
            ]
          : forwardedUserWords(message.text, parent && send);
        const at = DateTime.toEpochMillis(message.createdAt);
        for (const source of sources) {
          for (const [index, until] of through) {
            if (at > until) continue;
            const match = pending.get(index)?.exec(source)?.[0];
            if (match === undefined) continue;
            if (human || (threadId === callerThreadId && (externalLaunch || parent))) {
              verbatim[index] = match;
              pending.delete(index);
              through.delete(index);
            } else if (sender !== undefined && sender !== threadId) {
              enqueue(sender, index, at);
            }
          }
        }
        if (through.size === 0) break;
      }
      if (!page.hasEarlier) break;
      beforePosition = first.position;
    }
  }
  const missing = pending.keys().next();
  if (!missing.done) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Quote not found in the calling thread's user messages: "${userWords[missing.value]}". Copy the user's words exactly.`,
    });
  }
  return verbatim;
});

const forwardedUserWords = (
  text: string,
  mayStartWithTimeLimit: boolean,
): ReadonlyArray<string> => {
  const headerLine = "User's words:\n";
  const afterNotice = mayStartWithTimeLimit ? text.indexOf(`\n\n${headerLine}`) : -1;
  const body =
    text.startsWith(headerLine) || afterNotice === -1 ? text : text.slice(afterNotice + 2);
  const [header, ...lines] = body.split("\n");

  if (header !== "User's words:") return [];
  const quotes: string[] = [];
  let quote: string[] = [];
  for (const line of lines) {
    if (line.startsWith(">")) {
      quote.push(line.replace(/^> ?/u, ""));
      continue;
    }
    if (quote.length > 0) quotes.push(quote.join("\n"));
    quote = [];
    if (line !== "") break;
  }
  if (quote.length > 0) quotes.push(quote.join("\n"));
  return quotes;
};

export const delegatedPrompt = Effect.fnUntraced(function* (input: {
  readonly callerThreadId: ThreadId;
  readonly task: string;
  readonly userWords: ReadonlyArray<string>;
  readonly inheritContext: boolean;
  readonly timeLimitSeconds: number | undefined;
  readonly delegation: DelegationSettings;
  readonly turnItemText: (item: OrchestrationV2TurnItem) => string | null;
  readonly threadManagementFailure: (error: unknown) => OrchestratorMcpFailure;
}) {
  const { callerThreadId, task, userWords, turnItemText, threadManagementFailure } = input;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const newestFirst: string[] = [];
  let summary: string | null = null;
  if (input.inheritContext) {
    let beforePosition = Number.POSITIVE_INFINITY;
    while (true) {
      const page = yield* threadManagement
        .getTimelinePage(callerThreadId, {
          beforePosition,
          view: "delegation",
          limit: 100,
        })
        .pipe(Effect.mapError(threadManagementFailure));
      const first = page.items[0];
      if (first === undefined) break;
      const summaryIndex = page.items.findLastIndex(
        ({ item }) =>
          item.type === "compaction" && item.status === "completed" && !!item.summary?.trim(),
      );
      const summaryItem = page.items[summaryIndex]?.item;
      if (summaryItem !== undefined) {
        const text = turnItemText(summaryItem);
        summary = text === null ? null : renderInheritedText(text);
      }
      const laterRows = page.items.slice(summaryIndex + 1);
      const idsBySource = new Map<ThreadId, MessageId[]>();
      for (const { item, sourceThreadId } of laterRows) {
        if (item.type !== "user_message" && item.type !== "assistant_message") continue;
        const ids = idsBySource.get(sourceThreadId) ?? [];
        ids.push(item.messageId);
        idsBySource.set(sourceThreadId, ids);
      }
      const messagesBySource = new Map(
        yield* Effect.forEach(
          idsBySource,
          ([source, ids]) =>
            threadManagement.getMessagesById(source, ids).pipe(
              Effect.map((messages) => [source, messages] as const),
              Effect.mapError(threadManagementFailure),
            ),
          { concurrency: 1 },
        ),
      );
      for (const { item, sourceThreadId } of laterRows.reverse()) {
        if (item.type !== "user_message" && item.type !== "assistant_message") continue;
        const message = messagesBySource.get(sourceThreadId)?.get(item.messageId);
        if (
          message === undefined ||
          message.createdBy === "system" ||
          message.role === "system" ||
          message.delegatedCompletion !== undefined ||
          message.notification !== undefined ||
          message.workflowScript === true ||
          idleCompactionOf(message) !== undefined ||
          (message.role === "user" &&
            message.createdBy !== "user" &&
            message.senderThreadId === undefined &&
            message.linkedSender === undefined &&
            (message.creationSource === "server" || message.creationSource === "provider"))
        )
          continue;
        const text = turnItemText({ ...item, text: message.text });
        const body = renderInheritedText(text ?? "", message);
        if (!body) continue;
        const entry = `${item.type === "user_message" ? "User" : "Assistant"}: ${body}`;
        newestFirst.push(entry);
      }
      if (summaryIndex !== -1 || !page.hasEarlier) break;
      beforePosition = first.position;
    }
  }
  const firstMessage = buildDelegatedFirstMessage({
    task,
    userWords,
    summary,
    newestFirst,
    timeLimitNotice:
      input.timeLimitSeconds === undefined
        ? undefined
        : timeLimitNotice(input.timeLimitSeconds, input.delegation),
  });
  if (firstMessage === null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "The user's quotes and task exceed the child message limit. Shorten the task or copy shorter quotes exactly.",
    });
  }
  return firstMessage;
});
