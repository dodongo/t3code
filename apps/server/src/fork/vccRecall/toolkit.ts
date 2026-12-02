import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { readCaller } from "../../mcp/threadAccess.ts";
import { recall } from "./query.ts";

export const toolkit = Toolkit.make(
  Tool.make("t3_vcc_recall", {
    description:
      "Search your thread's recorded history across harnesses. Expand a hit with `t3_thread_read` using `threadId`, `itemId`, `textOffset: 0`, and `view: activity`. `scannedAll: false` means the search deadline left part of the scope unsearched.",
    parameters: Schema.Struct({
      query: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
      kind: Schema.optionalKey(Schema.Literals(["all", "messages", "tools"])),
      role: Schema.optionalKey(Schema.Literals(["user", "assistant"])),
      tool: Schema.optionalKey(Schema.String),
      scope: Schema.optionalKey(Schema.Literals(["thread", "lineage"])),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))),
      order: Schema.optionalKey(Schema.Literals(["desc", "asc"])),
    }),
    success: Schema.Struct({
      hits: Schema.Array(
        Schema.Struct({
          threadId: Schema.String,
          itemId: Schema.String,
          kind: Schema.Literals(["user", "assistant", "tool", "compaction", "subagent"]),
          time: Schema.String,
          toolName: Schema.optionalKey(Schema.String),
          isError: Schema.optionalKey(Schema.Boolean),
          snippet: Schema.String,
          totalChars: Schema.Int,
        }),
      ),
      truncated: Schema.Boolean,
      scannedAll: Schema.Boolean,
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [SqlClient, McpInvocationContext, ThreadManagementService],
  })
    .annotate(Tool.Title, "Recall thread history")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_vcc_recall: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { thread } = yield* McpInvocationContext;
      if (thread === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Recall requires a calling thread.",
        });
      }
      yield* readCaller();
      return yield* recall(thread.threadId, input).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "Could not search recorded history.",
            }),
        ),
      );
    }),
  ),
});
