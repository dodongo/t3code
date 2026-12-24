import type { MessageId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type * as DateTime from "effect/DateTime";

type TurnItemUpdate = Omit<
  Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>,
  "id"
>;

export function undeliveredSteerEvents(input: {
  readonly messageId: MessageId;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly source: OrchestrationV2Run;
  readonly senderRun: OrchestrationV2Run | null | undefined;
  readonly now: DateTime.Utc;
  readonly refusal: string;
  readonly noticeId: (run: OrchestrationV2Run) => TurnItemId;
}): ReadonlyArray<TurnItemUpdate> {
  const { messageId, turnItems, source, senderRun, now } = input;
  const events: Array<TurnItemUpdate> = [];
  const item = turnItems.find(
    (item) => item.type === "user_message" && item.messageId === messageId,
  );
  if (item !== undefined && item.status !== "cancelled") {
    events.push({
      type: "turn-item.updated",
      threadId: source.threadId,
      runId: source.id,
      occurredAt: now,
      payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
    });
  }
  for (const run of senderRun == null ? [source] : [source, senderRun]) {
    events.push({
      type: "turn-item.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: input.noticeId(run),
        threadId: run.threadId,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        type: "system_notice",
        level: "error",
        status: "completed",
        title: "Message not delivered",
        message: `The provider did not accept message ${messageId} to thread ${source.threadId}. ${input.refusal}`,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });
  }
  return events;
}
