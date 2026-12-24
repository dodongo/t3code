import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

export const pruneClientLabel = "t3 thread prune cli";
export const pruneDays = Schema.Int.check(Schema.isGreaterThanOrEqualTo(30));
export const pruneResult = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      project: Schema.String,
      lastActivity: Schema.String,
      count: Schema.Int,
      outcome: Schema.Literals(["candidate", "deleted", "kept", "failed"]),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
  skipped: Schema.Record(Schema.String, Schema.Int),
});
