import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type { EventSinkV2Shape } from "../../orchestration-v2/EventSink.ts";

export const isQueuedTaskCancellation = (
  eventSink: EventSinkV2Shape,
  stored: OrchestrationV2StoredEvent,
) => {
  const { event, commandId } = stored;
  if (
    event.type !== "run.updated" ||
    event.payload.status !== "cancelled" ||
    event.payload.startedAt !== null ||
    event.payload.delegatedTaskId === undefined ||
    commandId === null
  ) {
    return Effect.succeed(false);
  }
  return eventSink.readByCommandId({ commandId }).pipe(
    Stream.filter(
      (entry) =>
        entry.event.type === "subagent.updated" &&
        entry.event.payload.id === event.payload.delegatedTaskId &&
        entry.event.payload.cancelledRunId === event.payload.id,
    ),
    Stream.runHead,
    Effect.map(Option.isSome),
  );
};

export const hasLaterQueuedTaskCancellation = Effect.fnUntraced(function* (
  eventSink: EventSinkV2Shape,
  threadId: ThreadId,
  providerInstanceId: ProviderInstanceId,
  afterSequence: number,
) {
  return yield* eventSink
    .stream({
      threadId,
      eventType: "run.updated",
      afterSequence,
      throughSequence: yield* eventSink.latestSequence({ threadId }),
    })
    .pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" && event.payload.providerInstanceId === providerInstanceId,
      ),
      Stream.filterEffect((stored) => isQueuedTaskCancellation(eventSink, stored)),
      Stream.runHead,
      Effect.map(Option.isSome),
    );
});
