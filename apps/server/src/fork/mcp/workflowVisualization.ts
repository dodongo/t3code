import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { Workflows } from "../../workflows/Workflows.ts";
import { ForkHooks } from "../ForkHooks.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const toolkit = Toolkit.make(
  Tool.make("t3_workflow_visualize", {
    description:
      "Show a workflow graph in this thread. Supply either a runId to show run progress or a workflow definition name to show the definition.",
    parameters: Schema.Struct({
      runId: Schema.optional(Schema.String),
      workflow: Schema.optional(Schema.String),
    }),
    success: Schema.Struct({ shown: Schema.Literal(true) }),
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext, ThreadManagementService, Workflows],
  })
    .annotate(Tool.Title, "Show workflow graph")
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

export const handlers = McpToolAccess.toLayer(toolkit, {
  t3_workflow_visualize: McpToolAccess.actsAsCaller(({ runId, workflow }, caller) =>
    Effect.gen(function* () {
      const target = runId ?? workflow;
      if ((runId !== undefined && workflow !== undefined) || !target || target.length > 4096) {
        return yield* invalid(
          "Supply exactly one nonempty runId or workflow name within the URI limit.",
        );
      }
      const encoded = yield* Effect.try({
        try: () => encodeURIComponent(target),
        catch: () => invalid("Invalid workflow target encoding."),
      });
      const resourceUri = `ui://t3-workflow/${runId === undefined ? "definition" : "run"}/${encoded}`;
      if (resourceUri.length > 4096)
        return yield* invalid("Workflow graph URI exceeds 4096 characters.");
      const publish = yield* ForkHooks.inlinePublisher(caller);
      if (!publish) return yield* invalid("No active thread can display the workflow graph.");
      const workflows = yield* Workflows;
      if (runId !== undefined) {
        yield* workflows.get(runId).pipe(Effect.mapError(() => invalid("Workflow run not found.")));
      } else {
        const first = yield* Stream.runHead(workflows.watch);
        if (
          !Option.isSome(first) ||
          !("workflows" in first.value) ||
          !first.value.workflows.some(({ name }) => name === workflow)
        ) {
          return yield* invalid("Workflow definition not found.");
        }
      }
      yield* publish({
        t3McpApp: {
          server: "t3-workflow",
          tool: "visualize",
          attachmentId: "builtin:workflow-graph",
          resourceUri,
        },
      });
      return { shown: true } as const;
    }),
  ),
});
