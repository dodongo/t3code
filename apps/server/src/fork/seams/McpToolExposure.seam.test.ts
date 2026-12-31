import { realTest } from "../../../testkit/realTest.ts";
import * as DeviceClient from "../../device/DeviceClient.ts";
import { expect, it } from "@effect/vitest";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { DeviceId } from "@t3tools/contracts/device";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ProjectService from "../../project/ProjectService.ts";

import * as DeviceService from "@dotfiles/device/DeviceService";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import deviceToolsFixture from "../../mcp/testFixtures/t3-device-tools.json" with { type: "json" };
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";

import { IssuesToolkit } from "../../mcp/toolkits/issues/tools.ts";
import { PullRequestsToolkit } from "../../mcp/toolkits/pullRequests/tools.ts";
import { allowMcpTool } from "../mcp/agentToolPolicy.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");

it("keeps issue, PR and CI reads and thread operations but excludes remote writes", () => {
  const tools = [...Object.keys(IssuesToolkit.tools), ...Object.keys(PullRequestsToolkit.tools)];
  expect(tools.filter((name) => !allowMcpTool(name)).sort()).toEqual([
    "ci_rerun",
    "comment_on_issue",
    "create_issue",
    "pull_request_create",
    "pull_request_merge",
    "pull_request_respond",
    "pull_request_review",
    "pull_request_update",
    "set_issue_state",
  ]);
  expect(allowMcpTool("ci_cancel")).toBe(false);
});

realTest(it.effect)(
  "lists optional tools to a deferring client only after tool_search loads them",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopeFor = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: ThreadId.make(`thread-${token}`),
            providerSessionId: token,
            subagent: token === "childToken",
            providerInstanceId: ProviderInstanceId.make("copilot"),
          },
          client: undefined,
          capabilities: new Set(["orchestration", "device"]),
          issuedAt: 1,
        });
        let coordinatorId: ThreadId | undefined;
        let coordinatorReads = 0;
        let projectionReads = 0;
        const scopes = new Map([
          ["deferringToken", scopeFor("deferringToken")],
          ["proxyToken", scopeFor("proxyToken")],
          ["otherToken", scopeFor("otherToken")],
          ["mountToken", scopeFor("mountToken")],
          ["childToken", scopeFor("childToken")],
          ["linkedToken", scopeFor("linkedToken")],
          ["sideToken", scopeFor("sideToken")],
          ["coordinatorToken", scopeFor("coordinatorToken")],
        ]);
        const tool = (name: string, description: string) =>
          Tool.make(name, {
            description,
            parameters: Schema.Struct({ url: Schema.optional(Schema.String) }),
            success: Schema.Struct({ ok: Schema.Boolean }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
          });
        const disabledTool = Tool.make("disabled_secret", {
          description: "Hidden browser tool.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        }).annotate(McpSchema.EnabledWhen, () => false);
        const oversizedTool = Tool.make("oversized_budget_tool", {
          description: "Budget boundary test tool with a giant schema.",
          parameters: Schema.Struct({
            payload: Schema.String.annotate({ description: "x".repeat(8_500) }),
          }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
        const smallBudgetTool = Tool.make("small_budget_tool", {
          description: "Budget boundary test tool with a small schema.",
          parameters: Schema.Struct({ flag: Schema.optional(Schema.Boolean) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
        const OptionalToolkit = Toolkit.make(
          tool("delegate_task", "Delegates a task."),
          tool("create_threads", "Creates threads."),
          tool("t3_thread_launch", "Launches a thread."),
          tool("preview_open", "Opens a browser preview."),
          tool("schedule_task", "Schedules a task."),
          tool("create_issue", "Create an issue."),
          tool("pull_request_merge", "Merge a pull request."),
          tool("ci_rerun", "Re-run checks."),
          oversizedTool,
          smallBudgetTool,
          disabledTool,
        );
        const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
        const pngBytes = new Uint8Array([
          137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
        ]);
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.toolkitRegistration(
              OptionalToolkit,
              McpToolAccess.toLayer(OptionalToolkit, {
                delegate_task: reads,
                create_threads: reads,
                t3_thread_launch: reads,
                preview_open: reads,
                schedule_task: reads,
                create_issue: reads,
                pull_request_merge: reads,
                ci_rerun: reads,
                oversized_budget_tool: reads,
                small_budget_tool: reads,
                disabled_secret: reads,
              }),
            ),
            McpHttpServer.layerDeviceToolkit,
            McpHttpServer.layerToolSearch,
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(ForkHooks)({
              allowMcpTool,
              mainOrchestrator: Effect.sync(() => {
                coordinatorReads++;
                return coordinatorId;
              }),
              agentWorkspace: ForkHooks.keepAgentWorktree,
            }),
          ),
          Layer.provide(
            Layer.mock(ProjectionStoreV2)({
              getThread: (id) => {
                projectionReads++;
                const { thread } = McpToolAccessTestkit.idleThreadProjection(
                  McpToolAccessTestkit.liveThreadShell(id),
                );
                return Effect.succeed({
                  ...thread,
                  ...(id === "thread-linkedToken"
                    ? {
                        delegatedFrom: {
                          environmentId,
                          threadId: ThreadId.make("parent"),
                          title: "Parent",
                        },
                      }
                    : {}),
                  ...(id === "thread-sideToken"
                    ? { lineage: { ...thread.lineage, sideChat: true } }
                    : {}),
                });
              },
            }),
          ),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            DeviceClient.layerLocal.pipe(
              Layer.provideMerge(
                Layer.mock(DeviceService.DeviceService)({
                  locateSession: () => Effect.succeedNone,
                  sessionsForThread: (tid) =>
                    Effect.succeed([
                      {
                        threadId: tid,
                        hostId: "local",
                        deviceId: DeviceId.make("phone"),
                        platform: "ios",
                        openedAt: "2026-10-23T00:00:00Z",
                      },
                    ]),
                  screenshot: () =>
                    Effect.succeed({
                      device: {
                        hostId: "local",
                        id: DeviceId.make("phone"),
                        platform: "ios" as const,
                        name: "iPhone",
                        version: "18.0",
                        booted: true,
                        physical: false,
                      },
                      png: pngBytes,
                    }),
                }),
              ),
            ),
          ),
          Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-proxy-test-" })),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) => Effect.succeed(scopes.get(token)),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const session = (
          token: string,
          exposure?: "deferred" | "deferred-proxy",
          deviceMount = false,
        ) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
              ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
              ...(deviceMount ? { "t3-device-mount": "1" } : {}),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const rpcRaw = (method: string, params: object) =>
              httpClient
                .post("/mcp", {
                  headers: {
                    ...headers,
                    "mcp-session-id": initialize.headers["mcp-session-id"]!,
                    "mcp-protocol-version": "2025-06-18",
                  },
                  body: HttpBody.text(
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                    "application/json",
                  ),
                })
                .pipe(Effect.flatMap((response) => response.text));
            const rpc = (method: string, params: object) =>
              rpcRaw(method, params).pipe(
                // tool_search answers over SSE, after its list_changed notification.
                Effect.map((text): unknown =>
                  text
                    .split("\n")
                    .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                    .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                    .find((message) => message.id === 2),
                ),
              );
            const served = rpc("tools/list", {}).pipe(
              Effect.map(
                (body) =>
                  (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools,
              ),
            );
            return {
              served,
              listed: served.pipe(Effect.map((tools) => tools.map((listed) => listed.name).sort())),
              callRaw: (name: string, args: object) =>
                rpcRaw("tools/call", { name, arguments: args }),
              call: (name: string, args: object) =>
                rpc("tools/call", { name, arguments: args }).pipe(
                  Effect.map(
                    (body) =>
                      body as {
                        readonly result?: {
                          readonly isError?: boolean;
                          readonly structuredContent?: unknown;
                          readonly content?: ReadonlyArray<{
                            readonly type: string;
                            readonly text?: string;
                            readonly mimeType?: string;
                          }>;
                        };
                        readonly error?: { readonly message: string };
                      },
                  ),
                ),
            };
          });

        const child = yield* session("childToken");
        const linked = yield* session("linkedToken");
        const side = yield* session("sideToken");
        const proxyChild = yield* session("childToken", "deferred-proxy");
        const coordinator = yield* session("coordinatorToken");
        const launches = ["create_threads", "t3_thread_launch", "schedule_task"];
        expect(yield* coordinator.listed).toContain("delegate_task");
        coordinatorId = ThreadId.make("thread-coordinatorToken");
        const coordinatorTools = yield* coordinator.listed;
        const readsAfterDesignation = { coordinatorReads, projectionReads };
        expect(yield* coordinator.listed).toEqual(coordinatorTools);
        expect({ coordinatorReads, projectionReads }).toEqual(readsAfterDesignation);
        expect(coordinatorTools).toEqual(expect.arrayContaining(launches));
        expect(coordinatorTools).not.toContain("delegate_task");
        expect((yield* coordinator.call("delegate_task", {})).error?.message).toContain(
          "not found",
        );
        const restricted = ["delegate_task", ...launches];
        for (const participant of [child, linked, side]) {
          const tools = yield* participant.listed;
          for (const name of restricted) expect(tools).not.toContain(name);
        }
        for (const name of restricted) {
          expect((yield* child.call(name, {})).error?.message).toContain("not found");
          expect(
            (yield* proxyChild.call("tool_search", { query: name })).result?.structuredContent,
          ).toEqual({ tools: [] });
          expect(
            (yield* proxyChild.call("tool_call", { name, arguments: {} })).error?.message,
          ).toContain("not found");
        }
        const deferring = yield* session("deferringToken", "deferred");
        const proxying = yield* session("proxyToken", "deferred-proxy", true);
        const other = yield* session("otherToken");
        const mount = yield* session("mountToken", undefined, true);
        for (const name of ["create_issue", "pull_request_merge", "ci_rerun"]) {
          expect((yield* other.call(name, {})).error?.message).toContain("not found");
          expect(
            (yield* proxying.call("tool_search", { query: name })).result?.structuredContent,
          ).toEqual({ tools: [] });
          expect(
            (yield* proxying.call("tool_call", { name, arguments: {} })).error?.message,
          ).toContain("not found");
        }
        expect(yield* deferring.listed).toEqual(["delegate_task", "tool_search"]);
        expect(yield* proxying.listed).toEqual(["delegate_task", "tool_call", "tool_search"]);
        expect(yield* other.listed).toEqual([
          "create_threads",
          "delegate_task",
          "oversized_budget_tool",
          "preview_open",
          "schedule_task",
          "small_budget_tool",
          "t3_thread_launch",
        ]);
        expect(yield* mount.listed).toEqual([
          "create_threads",
          "delegate_task",
          "device_close",
          "device_list",
          "device_open",
          "device_screenshot",
          "oversized_budget_tool",
          "preview_open",
          "schedule_task",
          "small_budget_tool",
          "t3_thread_launch",
        ]);
        // Captured from the shipped build's tools/list: the mount must serve these bytes.
        expect(
          JSON.stringify({
            tools: (yield* mount.served).filter((served) => served.name.startsWith("device_")),
          }),
        ).toBe(JSON.stringify(deviceToolsFixture));
        expect((yield* other.call("device_screenshot", {})).error?.message).toContain(
          "Tool 'device_screenshot' not found",
        );
        // Unlisted tools stay callable.
        expect((yield* deferring.call("schedule_task", {})).result?.structuredContent).toEqual({
          ok: true,
        });

        // Dynamic deferred mode (Copilot): omits inputSchema and adds matches to tools/list.
        expect(
          (yield* deferring.call("tool_search", { query: "browser" })).result?.structuredContent,
        ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
        expect(yield* deferring.listed).toEqual(["delegate_task", "preview_open", "tool_search"]);

        // Proxy deferred mode (Antigravity): returns inputSchema, skips disabled tools and list_changed, keeps fixed list.
        const proxySearchRaw = yield* proxying.callRaw("tool_search", { query: "browser" });
        expect(proxySearchRaw).not.toContain("notifications/tools/list_changed");
        const proxySearch = yield* proxying.call("tool_search", { query: "browser" });
        expect(proxySearch.result?.structuredContent).toEqual({
          tools: [
            {
              name: "preview_open",
              description: "Opens a browser preview.",
              inputSchema: expect.objectContaining({ type: "object" }),
            },
          ],
        });
        expect(yield* proxying.listed).toEqual(["delegate_task", "tool_call", "tool_search"]);

        expect(
          (yield* proxying.call("tool_search", { query: "remind me tomorrow" })).result
            ?.structuredContent,
        ).toEqual({
          tools: [
            {
              name: "schedule_task",
              description: "Schedules a task.",
              inputSchema: expect.objectContaining({ type: "object" }),
            },
          ],
        });

        // An oversized schema falls back to name + description so the whole response stays <= 8 KB, while small matches keep schemas.
        const budgetSearch = yield* proxying.call("tool_search", { query: "budget" });
        const budgetPayload = budgetSearch.result?.structuredContent as {
          readonly tools: ReadonlyArray<{
            readonly name: string;
            readonly description: string;
            readonly inputSchema?: unknown;
          }>;
        };
        expect(Buffer.byteLength(JSON.stringify(budgetPayload), "utf8")).toBeLessThanOrEqual(8_000);
        expect(budgetPayload.tools).toEqual([
          {
            name: "oversized_budget_tool",
            description: "Budget boundary test tool with a giant schema.",
          },
          {
            name: "small_budget_tool",
            description: "Budget boundary test tool with a small schema.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ]);

        // tool_call invokes optional tools, preserves image content, blocks disabled/meta tools, and returns schema on bad args.
        expect(
          (yield* proxying.call("tool_call", { name: "schedule_task", arguments: {} })).result
            ?.structuredContent,
        ).toEqual({ ok: true });
        // Core tools such as delegate_task also work through tool_call if the agent evicts them.
        expect(
          (yield* proxying.call("tool_call", { name: "delegate_task", arguments: {} })).result
            ?.structuredContent,
        ).toEqual({ ok: true });
        const imageCall = yield* proxying.call("tool_call", {
          name: "device_screenshot",
          arguments: {},
        });
        expect(imageCall.result?.content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ type: "image", mimeType: "image/png" }),
          ]),
        );
        const blockedMeta = yield* proxying.call("tool_call", { name: "tool_call", arguments: {} });
        expect(blockedMeta.error?.message).toContain("Cannot invoke 'tool_call'");
        const blockedDisabled = yield* proxying.call("tool_call", {
          name: "disabled_secret",
          arguments: {},
        });
        expect(blockedDisabled.error?.message).toContain("Tool 'disabled_secret' not found");
        const badArgs = yield* proxying.call("tool_call", {
          name: "preview_open",
          arguments: { url: 123 },
        });
        expect(badArgs.result?.isError).toBe(true);
        expect(badArgs.result?.content?.[0]?.text).toContain("Expected inputSchema:");
        expect(yield* other.listed).toEqual([
          "create_threads",
          "delegate_task",
          "oversized_budget_tool",
          "preview_open",
          "schedule_task",
          "small_budget_tool",
          "t3_thread_launch",
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
