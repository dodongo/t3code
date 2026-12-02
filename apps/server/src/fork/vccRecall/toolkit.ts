import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql/SqlClient";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { readCaller } from "../../mcp/threadAccess.ts";
import { recall } from "./query.ts";

export const toolkit = Toolkit.make(
  Tool.make("t3_vcc_recall", {
    description:
      'Search your own thread, including what compaction removed. The jq filter runs once per item on {itemId, ordinal, harness, kind, toolName, mcpServer, mcpTool, isError, time, text}. toolName is the name as the harness called it. mcpServer and mcpTool identify the MCP tool across harnesses and are null when unknown. Examples: `select((.text // "") | ascii_downcase | contains("needle")) | {itemId, kind, text: .text[:300]}` and `select(.mcpServer == "codemode") | {itemId, isError}`. Results stop at about 8 KB, so project only needed fields. Newest first unless order is "asc". While next is present, repeat with the same arguments and cursor set to next. Open a hit with t3_thread_read using your threadId, itemId, textOffset: 0, and view: "activity". Use t3_thread_search for other threads.',
    parameters: Schema.Struct({
      filter: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
      cursor: Schema.optionalKey(
        Schema.String.annotate({ description: "Pass the previous page's next value to continue." }),
      ),
      order: Schema.optionalKey(Schema.Literals(["desc", "asc"])),
    }),
    success: Schema.Struct({
      results: Schema.Array(Schema.Json),
      truncated: Schema.Boolean,
      scannedAll: Schema.Boolean,
      errors: Schema.optionalKey(Schema.Struct({ first: Schema.String, count: Schema.Int })),
      next: Schema.optionalKey(
        Schema.String.annotate({ description: "Use this cursor to fetch the next page." }),
      ),
    }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      ChildProcessSpawner.ChildProcessSpawner,
      SqlClient,
      McpInvocationContext,
      ThreadManagementService,
    ],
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
