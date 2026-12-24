import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PreviewTabId } from "@t3tools/contracts/preview";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  PREVIEW_AUTOMATION_SERVER_OPERATIONS,
  type PreviewAutomationRequest,
} from "@t3tools/contracts/previewAutomation";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../../mcp/PreviewAutomationBroker.ts";
import { layerFill, PreviewFillToolkit } from "./previewFill.ts";

describe("preview_request_fill", () => {
  const LOGIN = "https://login.example.test";
  const tabId = PreviewTabId.make("login-tab");
  const scopeLayer = Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"] as const),
    issuedAt: 1,
  });
  const runFill = (
    answer:
      | { readonly status: "saved"; readonly value: Redacted.Redacted<string> }
      | { readonly status: "declined"; readonly note: string },
    options: { readonly fillFails?: boolean } = {},
  ) => {
    const asked: unknown[] = [];
    return Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const requests: PreviewAutomationRequest[] = [];
      const events = yield* broker.connect({
        clientId: "client-1",
        environmentId: scope.environmentId,
        supportedOperations: PREVIEW_AUTOMATION_SERVER_OPERATIONS,
      });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests.push(event.request);
        const input = event.request.input as { readonly value?: string };
        const failing = options.fillFails === true && input.value !== undefined;
        return broker.respond({
          clientId: "client-1",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ...(failing
            ? {
                ok: false,
                error: {
                  _tag: "PreviewAutomationTargetNotEditableError",
                  message: "The field is now on a different site than the one the user was shown.",
                },
              }
            : {
                ok: true,
                result:
                  event.request.operation === "fill"
                    ? { tabId, origin: LOGIN }
                    : { available: true, visible: true, tabId, url: `${LOGIN}/signin` },
              }),
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);
      const toolkit = yield* PreviewFillToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(layerFill)),
      );
      const results = yield* toolkit
        .handle("preview_request_fill", {
          locator: "aria-ref=t3-1-e5",
          label: "Example password",
          reason: "Sign in to check the order history.",
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      return { result: results.at(-1)?.result, requests, asked };
    }).pipe(
      Effect.provideService(
        OrchestratorMcpService.OrchestratorMcpService,
        OrchestratorMcpService.OrchestratorMcpService.of({
          requestBrowserValue: (_scope: unknown, input: unknown) =>
            Effect.sync(() => {
              asked.push(input);
              return answer;
            }),
        } as unknown as OrchestratorMcpService.OrchestratorMcpService["Service"]),
      ),
      Effect.provide(
        Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer, scopeLayer).pipe(
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  };

  const fills = (requests: ReadonlyArray<PreviewAutomationRequest>) =>
    requests.filter((request) => request.operation === "fill");

  it.effect("checks the field, asks with the page's site, then fills only the page", () =>
    Effect.gen(function* () {
      const { result, requests, asked } = yield* runFill({
        status: "saved",
        value: Redacted.make("correct horse"),
      });
      expect(result).toMatchObject({ status: "filled" });
      expect(JSON.stringify(result)).not.toContain("correct horse");
      expect(asked).toEqual([
        {
          label: "Example password",
          reason: "Sign in to check the order history.",
          url: LOGIN,
          timeoutMs: undefined,
          clientRequestId: undefined,
        },
      ]);
      expect(fills(requests).map(({ input, tabId: target }) => ({ input, target }))).toEqual([
        { input: { locator: "aria-ref=t3-1-e5", kind: "password" }, target: undefined },
        {
          input: {
            locator: "aria-ref=t3-1-e5",
            kind: "password",
            value: "correct horse",
            expectedOrigin: LOGIN,
          },
          target: tabId,
        },
      ]);
    }),
  );

  it.effect("drops the value and says the page changed when the fill is refused", () =>
    Effect.gen(function* () {
      const { result } = yield* runFill(
        { status: "saved", value: Redacted.make("correct horse") },
        { fillFails: true },
      );
      expect(result).toMatchObject({ status: "field_changed" });
      expect(JSON.stringify(result)).not.toContain("correct horse");
    }),
  );

  it.effect("a declined card fills nothing", () =>
    Effect.gen(function* () {
      const { result, requests } = yield* runFill({
        status: "declined",
        note: "The user declined.",
      });
      expect(result).toMatchObject({ status: "declined", note: "The user declined." });
      expect(fills(requests)).toHaveLength(1);
    }),
  );
});
