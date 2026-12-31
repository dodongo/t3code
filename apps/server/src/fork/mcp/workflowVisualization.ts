import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { MCP_APP_MIME_TYPE } from "@t3tools/shared/mcpApp";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ServerConfig, resolveStaticDir } from "../../config.ts";
import { snapshotMcpApp } from "../../mcpApps/McpAppSnapshot.ts";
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
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService,
      Workflows,
      ServerConfig,
      FileSystem.FileSystem,
      Path.Path,
    ],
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
      if (!publish || !caller.caller)
        return yield* invalid("No active thread can display the workflow graph.");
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
      const config = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = config.staticDir ?? (yield* resolveStaticDir());
      const unavailable = () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Cannot load the workflow graph. Build the web client first.",
        });
      if (!dir) return yield* unavailable();
      const template = yield* fs
        .readFileString(path.join(dir, "workflow-graph.html"))
        .pipe(Effect.mapError(unavailable));
      if (!template.includes("__WORKFLOW_URI__")) return yield* unavailable();
      const app = yield* snapshotMcpApp({
        attachmentsDir: config.attachmentsDir,
        threadId: caller.caller.id,
        server: "t3-workflow",
        tool: "visualize",
        resourceUri,
        contents: [
          {
            uri: resourceUri,
            mimeType: MCP_APP_MIME_TYPE,
            text: template
              .replace(
                "__WORKFLOW_ENVIRONMENT__",
                encodeURIComponent(
                  (yield* McpInvocationContext.McpInvocationContext).environmentId,
                ),
              )
              .replace("__WORKFLOW_URI__", resourceUri),
          },
        ],
      }).pipe(Effect.mapError(unavailable));
      if (!app) return yield* unavailable();
      yield* publish({ t3McpApp: { ...app, server: "t3-workflow", tool: "visualize" } }).pipe(
        Effect.onError(() =>
          fs
            .remove(path.join(config.attachmentsDir, `${app.attachmentId}.html`), { force: true })
            .pipe(Effect.catch(Effect.logWarning)),
        ),
      );
      return { shown: true } as const;
    }),
  ),
});
