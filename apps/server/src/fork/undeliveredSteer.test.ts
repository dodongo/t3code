import { assert, it } from "@effect/vitest";
import { MessageId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { makeRun, makeThread } from "./testkit/ForkTestLayer.ts";
import { undeliveredSteerEvents } from "./undeliveredSteer.ts";

it("undeliveredSteerEvents notifies both the sender and target", () => {
  const source = makeRun(makeThread("thread:target"), 1);
  const sender = makeRun(makeThread("thread:sender"), 1);
  const refusal = "Queueing is disabled for this message.";
  const events = undeliveredSteerEvents({
    messageId: MessageId.make("message:refused"),
    source,
    senderRun: sender,
    turnItems: [],
    now: DateTime.makeUnsafe("2026-06-21T00:00:00Z"),
    refusal,
    noticeId: (run) => TurnItemId.make(`${run.id}:notice`),
  });
  assert.deepEqual(
    events.map(({ threadId }) => threadId),
    [source.threadId, sender.threadId],
  );
  for (const { payload } of events) {
    assert.equal(payload.type, "system_notice");
    if (payload.type === "system_notice") {
      assert.equal(payload.level, "error");
      assert.include(payload.message, refusal);
    }
  }
});
