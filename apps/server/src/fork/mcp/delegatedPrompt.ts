import type { DelegationSettings } from "@t3tools/contracts/settings";
import {
  idleCompactionOf,
  type OrchestrationV2ConversationMessage as Message,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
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
  const sequences = yield* Cache.make({
    capacity: 8,
    lookup: Effect.fnUntraced(function* (threadId: ThreadId) {
      const throughSequence = yield* threadManagement.getThreadEventSequence(threadId);
      return yield* threadManagement
        .streamStoredEventsFrom({
          threadId,
          eventType: "message.updated",
          throughSequence,
        })
        .pipe(
          Stream.runFold(
            () => new Map<MessageId, Map<string, number>>(),
            (order, { event, sequence }) => {
              if (event.type !== "message.updated" || event.payload.role !== "user") return order;
              const { id, text } = event.payload;
              const versions = order.get(id) ?? new Map<string, number>();
              if (!versions.has(text)) versions.set(text, sequence);
              order.set(id, versions);
              return order;
            },
          ),
        );
    }, Effect.mapError(threadManagementFailure)),
  });
  const sequenceOf = Effect.fnUntraced(function* (message: Message) {
    const order = yield* Cache.get(sequences, message.threadId);
    return order.get(message.id)?.get(message.text);
  });
  const earlier = Effect.fnUntraced(function* (a: Message, b: Message) {
    if (a.id === b.id) return false;
    if (DateTime.isLessThan(a.updatedAt, b.createdAt)) return true;
    if (DateTime.isGreaterThan(a.createdAt, b.createdAt)) return false;
    const left = yield* sequenceOf(a);
    if (left === undefined) return false;
    const right = yield* sequenceOf(b);
    return right !== undefined && left < right;
  });
  type Bounds = Map<number, Message | undefined>;
  const visited = new Map<ThreadId, Bounds>();
  const peerPageLimit = 128;
  const threads = yield* Cache.make({
    capacity: peerPageLimit + 1,
    lookup: (threadId: ThreadId) =>
      threadManagement.getThreadRecords(threadId, []).pipe(
        Effect.map(({ thread }) => thread),
        Effect.mapError(threadManagementFailure),
      ),
  });
  class PageKey extends Data.Class<{ threadId: ThreadId; beforePosition: number }> {}
  const pages = yield* Cache.make({
    capacity: 8,
    lookup: Effect.fnUntraced(function* ({ threadId, beforePosition }: PageKey) {
      const thread = yield* Cache.get(threads, threadId);
      if (threadId !== callerThreadId && thread.lineage.relationshipToParent === "subagent") return;
      const hasLaunch =
        thread.delegatedFrom != null ||
        (thread.createdBy === "agent" &&
          thread.creationSource === "mcp" &&
          thread.lineage.relationshipToParent === null &&
          thread.forkedFrom === null);
      const page = yield* threadManagement
        .getTimelinePage(threadId, { beforePosition, view: "delegation", limit: 100 })
        .pipe(Effect.mapError(threadManagementFailure));
      const first = page.items[0];
      if (first === undefined) return;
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
      return {
        thread,
        userRows: userRows.reverse(),
        messagesBySource,
        launchRow,
        next: page.hasEarlier ? first.position : undefined,
      };
    }),
  });
  type Search = { threadId: ThreadId; through: Bounds; beforePosition: number };
  const older: Search[] = [];
  const senders = new Map<ThreadId, Bounds>([
    [callerThreadId, new Map([...pending.keys()].map((index) => [index, undefined]))],
  ]);
  let peerPages = 0;
  while (pending.size > 0) {
    const senderPage = senders.entries().next();
    const search = senderPage.done
      ? older.shift()
      : {
          threadId: senderPage.value[0],
          through: senderPage.value[1],
          beforePosition: Number.POSITIVE_INFINITY,
        };
    if (search === undefined) break;
    const { threadId, through, beforePosition } = search;
    senders.delete(threadId);
    for (const index of through.keys()) if (!pending.has(index)) through.delete(index);
    if (through.size === 0) continue;
    if (threadId !== callerThreadId && peerPages++ >= peerPageLimit) continue;
    const page = yield* Cache.get(pages, new PageKey({ threadId, beforePosition }));
    if (page === undefined) continue;
    const { thread, userRows, messagesBySource, launchRow } = page;
    const latest = Math.max(
      ...Array.from(through.values(), (until) =>
        until === undefined ? Infinity : DateTime.toEpochMillis(until.createdAt),
      ),
    );
    for (const row of userRows) {
      const { messageId, sourceThreadId } = row;
      const message = messagesBySource.get(sourceThreadId)?.get(messageId);
      if (
        message?.role !== "user" ||
        message.notification !== undefined ||
        message.delegatedCompletion !== undefined ||
        message.creationSource === "server" ||
        DateTime.toEpochMillis(message.createdAt) > latest
      )
        continue;
      const human = message.createdBy === "user";
      const sender = message.senderThreadId;
      const send = /^message:mcp:[^:]*:thread-send:/u.test(message.id);
      const launch = row === launchRow && !send;
      const externalLaunch = launch && sender === undefined;
      const parent =
        sender !== undefined &&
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
      for (const source of sources) {
        for (const [index, until] of through) {
          const match = pending.get(index)?.exec(source)?.[0];
          if (match === undefined || (until !== undefined && !(yield* earlier(message, until))))
            continue;
          if (human || (threadId === callerThreadId && (externalLaunch || parent))) {
            verbatim[index] = match;
            pending.delete(index);
            through.delete(index);
          } else if (sender !== undefined && sender !== threadId && sender !== callerThreadId) {
            const seen = visited.get(sender) ?? new Map<number, Message>();
            const previous = seen.get(index);
            if (previous !== undefined && !(yield* earlier(previous, message))) continue;
            seen.set(index, message);
            visited.set(sender, seen);
            const bounds = senders.get(sender) ?? new Map<number, Message>();
            bounds.set(index, message);
            senders.set(sender, bounds);
          }
        }
      }
      if (through.size === 0) break;
    }
    if (page.next !== undefined && through.size > 0)
      older.push({ threadId, through, beforePosition: page.next });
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
