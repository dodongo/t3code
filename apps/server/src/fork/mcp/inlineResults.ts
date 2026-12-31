import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { HTML_RENDER_TOOL_NAME, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { SEND_TO_USER_TOOL_NAME } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ForkHooks } from "../ForkHooks.ts";

export type InlineOutput =
  | { readonly htmlRender: HtmlRenderReference }
  | { readonly sentMessage: string }
  | {
      readonly t3McpApp: {
        readonly server: "t3-workflow";
        readonly tool: "visualize";
        readonly attachmentId: "builtin:workflow-graph";
        readonly resourceUri: string;
      };
    };

export const layerInlineResults = Layer.effect(
  ForkHooks,
  Effect.gen(function* () {
    const hooks = yield* ForkHooks;
    const projections = yield* ProjectionStoreV2;
    const sink = yield* EventSinkV2;
    const ids = yield* IdAllocatorV2;
    const inactive = new OrchestratorMcpFailure({
      code: "parent_not_active",
      message: "The calling run is no longer active.",
    });
    const publishInlineResult = Effect.fn("ForkHooks.publishInlineResult")(
      function* (threadId: ThreadId, runId: RunId, output: InlineOutput) {
        const run = yield* projections.getRun(threadId, runId);
        if (!run || (run.status !== "running" && run.status !== "waiting")) return yield* inactive;
        const now = yield* DateTime.now;
        const id = yield* ids.allocate.event({ threadId });
        const html = "htmlRender" in output;
        const workflow = "t3McpApp" in output;
        const written = yield* sink.write({
          onlyIf: projections.getThreadShell(threadId).pipe(
            Effect.map(
              (shell) =>
                shell?.activeRunId === runId &&
                shell.archivedAt === null &&
                shell.deletedAt === null,
            ),
            Effect.orElseSucceed(() => false),
          ),
          events: [
            {
              id,
              type: "turn-item.updated",
              threadId,
              runId,
              ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                id: ids.derive.runSignalTurnItem({ runId, signal: `inline:${id}` }),
                threadId,
                runId,
                nodeId: run.rootNodeId,
                providerThreadId: run.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "completed",
                title: html
                  ? output.htmlRender.title
                  : workflow
                    ? "Workflow graph"
                    : "Sent a message",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "dynamic_tool",
                toolName: html
                  ? HTML_RENDER_TOOL_NAME
                  : workflow
                    ? "t3-workflow.visualize"
                    : SEND_TO_USER_TOOL_NAME,
                input: {},
                output,
              },
            },
          ],
        });
        if (written.length === 0) return yield* inactive;
      },
      (effect) =>
        effect.pipe(
          Effect.mapError((error) =>
            error._tag === "OrchestratorMcpFailure"
              ? error
              : new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Could not save the inline result.",
                }),
          ),
        ),
    );
    const threads = yield* ThreadManagementService;
    return {
      ...hooks,
      publishInlineResult,
      ...(hooks.codemodeTasks
        ? {
            codemodeRequest: hooks.codemodeTasks.bind({
              projections,
              sink,
              ids,
              threads,
            }),
          }
        : {}),
    };
  }),
);
