import { expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2CreationSource } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import { beforeQueuedDelivery } from "./queueBan.ts";

it.effect.each(
  OrchestrationV2CreationSource.literals.flatMap((creationSource) =>
    (["dispatch", "declinedSteer"] as const).map((reason) => ({ creationSource, reason })),
  ),
)("beforeQueuedDelivery: $creationSource on $reason", ({ creationSource, reason }) =>
  Effect.gen(function* () {
    const decision = beforeQueuedDelivery({
      messageId: MessageId.make("queue-ban-message"),
      creationSource,
      reason,
      threadId: ThreadId.make("target"),
    });
    if (creationSource === "mcp") {
      const refusal = yield* Effect.flip(decision);
      expect(refusal.message).toContain('Use mode "auto"');
    } else {
      yield* decision;
    }
  }),
);
