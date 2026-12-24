import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  type PreviewAutomationRequest,
} from "@t3tools/contracts/previewAutomation";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import { layerStandard } from "../../mcp/toolkits/preview/handlers.ts";
import { PreviewStandardToolkit } from "../../mcp/toolkits/preview/tools.ts";

it.effect.each([
  { timeoutMs: undefined, value: null },
  { timeoutMs: 3_000, value: { tabId: "other-tab", count: 3 } },
])("keeps the script result separate from the actual browser tab: $value", ({ timeoutMs, value }) =>
  Effect.gen(function* () {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const requests: PreviewAutomationRequest[] = [];
    const connected = yield* Deferred.make<void>();
    const tabId = PreviewTabId.make("script-tab");
    const url = "https://preview.example.test";
    const browser = yield* broker.connect({
      clientId: "script-browser",
      environmentId: scope.environmentId,
      supportedOperations: PREVIEW_AUTOMATION_SERVER_OPERATIONS,
    });
    yield* Stream.runForEach(browser, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      requests.push(event.request);
      return broker.respond({
        clientId: "script-browser",
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: event.request.operation === "script" ? value : { available: true, tabId, url },
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const script = "return null;";
    const result = yield* toolkit
      .handle("preview_script", {
        tabId,
        script,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toEqual({ value, toolIcon: { _tag: "website", pageUrl: url } });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      operation: "script",
      tabId,
      tabIdExplicit: true,
      input: { script, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
      timeoutMs: timeoutMs ?? 30_000,
    });
    expect(requests[1]).toMatchObject({ operation: "status", tabId });
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("script-preview"),
      requestNamespace: "script-session",
      thread: {
        threadId: ThreadId.make("script-thread"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: "script-session",
      },
      client: undefined,
      capabilities: new Set(["preview"] as const),
      issuedAt: 1,
    }),
    Effect.provide(
      Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
