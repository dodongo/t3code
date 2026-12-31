import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EventId, MessageId, ProviderThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  htmlRenderFromToolItem,
  mcpAppFromToolItem,
  sentMessageFromToolItem,
} from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  liveThreadsLayer,
} from "../../mcp/McpToolAccess.testkit.ts";
import { client, declaredFailure, scope, threadId } from "../../mcp/toolkits/core.test-support.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../../preview/PreviewBrowser.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as Workflows from "../../workflows/Workflows.ts";
import * as WorkflowVisualization from "../mcp/workflowVisualization.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { layerInlineResults } from "../mcp/inlineResults.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";

const stores = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
);
const tools = Layer.mergeAll(
  McpHttpServer.toolkitRegistration(
    WorkflowVisualization.toolkit,
    WorkflowVisualization.handlers,
  ).pipe(
    Layer.provide(
      Layer.succeed(
        Workflows.Workflows,
        Workflows.Workflows.of({
          ...Workflows.disabled,
          watch: Stream.make({
            workflows: [{ name: "demo/watch", version: 1, triggers: [] }],
            runs: [],
            questions: [],
          }),
        }),
      ),
    ),
  ),
  McpHttpServer.layerHtmlToolkit,
  McpHttpServer.layerMessageToolkit,
  McpHttpServer.layerToolSearch,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(
    layerInlineResults.pipe(
      Layer.provideMerge(stores),
      Layer.provide(IdAllocator.layer),
      Layer.provide(ForkHooks.noop),
    ),
  ),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provide(liveThreadsLayer),
  Layer.provide(ThreadViewers.layer),
  Layer.provide(PreviewBrowser.layer),
  Layer.provideMerge(
    Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, staticDir: config.baseDir })),
    ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-inline-results-" }))),
  ),
  Layer.provide(DocumentText.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("publishes direct and nested results once even when the caller discards the reply", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const server = yield* McpServer.McpServer;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const now = yield* DateTime.now;
    const { thread } = idleThreadProjection(liveThreadShell(threadId));
    const runId = RunId.make("run:mcp-test");
    const message = { message: "### Chart\n\n**Shown verbatim**" };
    const page = { html: "<p>Data</p>", title: "Chart", height: 240 };
    const call = (name: string, args: Record<string, unknown>) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    yield* sink.write({
      events: [
        {
          id: EventId.make("created"),
          threadId,
          occurredAt: now,
          type: "thread.created",
          payload: thread,
        },
      ],
    });
    const before = yield* fs.readDirectory(config.attachmentsDir);
    expect(declaredFailure(yield* call("html_render", page))).toMatchObject({
      code: "parent_not_active",
    });
    expect(declaredFailure(yield* call("send_to_user", message))).toMatchObject({
      code: "parent_not_active",
    });
    expect(yield* sessions.takeToolResult(threadId, "send_to_user", message)).toEqual({
      isError: true,
    });
    expect(yield* fs.readDirectory(config.attachmentsDir)).toEqual(before);
    yield* sink.write({
      events: [
        {
          id: EventId.make("started"),
          threadId,
          occurredAt: now,
          type: "run.created",
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: ProviderThreadId.make("provider:thread"),
            userMessageId: MessageId.make("prompt"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    for (const [name, args] of [
      ["html_render", page],
      ["send_to_user", message],
    ] as const) {
      const result = yield* call(name, args);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ message: expect.any(String) });
      for (const toolName of [`mcp__t3-code__${name}`, "execute"]) {
        for (const output of [result.content, result.structuredContent]) {
          expect(htmlRenderFromToolItem({ toolName, output })).toBeUndefined();
          expect(sentMessageFromToolItem({ toolName, output })).toBeUndefined();
        }
      }
      yield* call("tool_call", { name, arguments: args }).pipe(Effect.asVoid);
    }
    expect(yield* sessions.takeHtmlRender(threadId, page)).toBeUndefined();
    expect(yield* sessions.takeToolResult(threadId, "send_to_user", message)).toBeUndefined();
    const { turnItems } = yield* projections.getThreadProjection(threadId);
    expect(turnItems).toHaveLength(4);
    expect(new Set(turnItems.map((item) => item.id)).size).toBe(4);
    const pages = [];
    const messages = [];
    for (const item of turnItems) {
      expect(item).toMatchObject({
        threadId,
        runId,
        status: "completed",
        type: "dynamic_tool",
        input: {},
      });
      if (item.type !== "dynamic_tool") throw new Error("not a tool");
      const render = htmlRenderFromToolItem(item);
      if (render) {
        expect(render).toMatchObject({ height: 240, title: "Chart" });
        pages.push(render.attachmentId);
      } else messages.push(sentMessageFromToolItem(item));
    }
    expect(new Set(pages).size).toBe(2);
    expect(messages).toEqual([message.message, message.message]);
    expect(yield* fs.readDirectory(config.attachmentsDir)).toEqual(
      expect.arrayContaining(pages.map((id) => `${id}.html`)),
    );
    const visualize = "t3_workflow_visualize";
    for (const args of [
      {},
      { runId: "run", workflow: "demo/watch" },
      { workflow: "missing" },
      { runId: "missing" },
    ]) {
      expect(declaredFailure(yield* call(visualize, args))).toMatchObject({
        code: "invalid_request",
      });
    }
    expect((yield* projections.getThreadProjection(threadId)).turnItems).toEqual(turnItems);
    yield* fs.writeFileString(
      config.baseDir + "/workflow-graph.html",
      '<html><head></head><body data-environment="__WORKFLOW_ENVIRONMENT__" data-uri="__WORKFLOW_URI__"></body></html>',
    );
    expect((yield* call(visualize, { workflow: "demo/watch" })).structuredContent).toEqual({
      shown: true,
    });
    const items = (yield* projections.getThreadProjection(threadId)).turnItems;
    expect(items).toHaveLength(5);
    expect(items.at(-1)).toMatchObject({
      threadId,
      runId,
      type: "dynamic_tool",
      toolName: "t3-workflow.visualize",
      output: {
        t3McpApp: {
          server: "t3-workflow",
          tool: "visualize",
          attachmentId: expect.stringMatching(/-html$/),
          resourceUri: "ui://t3-workflow/definition/demo%2Fwatch",
        },
      },
    });
    const item = items.at(-1);
    const app = item?.type === "dynamic_tool" ? mcpAppFromToolItem(item) : undefined;
    expect(app).toBeDefined();
    const document = yield* fs.readFileString(
      config.attachmentsDir + "/" + app?.attachmentId + ".html",
    );
    expect(document).toContain('data-uri="ui://t3-workflow/definition/demo%2Fwatch"');
    expect(document).toContain(`data-environment="${scope.environmentId}"`);
    expect(document).toContain("Content-Security-Policy");
  }).pipe(Effect.provide(tools)),
);
