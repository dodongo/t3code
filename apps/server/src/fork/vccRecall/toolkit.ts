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
      'Search your own thread\'s history, including what compaction removed from your context: messages, tool calls and output, summaries, and subagent results. Use it when the summary lacks a detail you need, such as a path, command, error, decision, or result. An item matches when it contains every whitespace-separated term, in any order, ignoring ASCII case; quote a phrase to keep it together. Start with one or two distinctive terms, such as an identifier, path, commit, or error text, and drop terms when nothing matches. Hits are newest first; `order: "asc"` starts from the oldest. While `next` is present, even with no hits, call again with the same arguments and `cursor` set to `next`. Open a hit with `t3_thread_read` using its `threadId` and `itemId`, `textOffset: 0`, and `view: "activity"`. For other threads, use `t3_thread_search`.',
    parameters: Schema.Struct({
      query: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
      cursor: Schema.optionalKey(
        Schema.String.annotate({ description: "Pass the previous page’s next value to continue." }),
      ),
      kind: Schema.optionalKey(Schema.Literals(["all", "messages", "tools"])),
      role: Schema.optionalKey(Schema.Literals(["user", "assistant"])),
      tool: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 }))),
      order: Schema.optionalKey(Schema.Literals(["desc", "asc"])),
    }),
    success: Schema.Struct({
      hits: Schema.Array(
        Schema.Struct({
          threadId: Schema.String,
          itemId: Schema.String,
          kind: Schema.String,
          time: Schema.String,
          toolName: Schema.optionalKey(Schema.String),
          isError: Schema.optionalKey(Schema.Boolean),
          snippet: Schema.String,
          totalChars: Schema.Int,
        }),
      ),
      truncated: Schema.Boolean,
      scannedAll: Schema.Boolean,
      next: Schema.optionalKey(
        Schema.String.annotate({ description: "Use this cursor to fetch the next page." }),
      ),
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

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);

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
        Effect.mapError((error) =>
          isOrchestratorMcpFailure(error)
            ? error
            : new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Could not search recorded history.",
              }),
        ),
      );
    }),
  ),
});
