import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type McpAppRequestError,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { layerMcpAppServerPolicy } from "../fork/mcp/mcpAppServerPolicy.testkit.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpAppModelContext from "./McpAppModelContext.ts";
import * as McpAppRequests from "./McpAppRequests.ts";

const now = DateTime.makeUnsafe(0);
const projectId = ProjectId.make("project-app");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const threadId = ThreadId.make("thread-app");
const itemId = TurnItemId.make("item-app");
const providerThreadId = ProviderThreadId.make("provider-thread-app");
const providerSessionId = ProviderSessionId.make("provider-session-app");
const forkId = ThreadId.make("thread-fork");
const unrelatedId = ThreadId.make("thread-unrelated");
const deepForkId = (depth: number) => ThreadId.make(`thread-deep-${depth}`);

const makeAppThread = (
  id: ThreadId,
  lineage: OrchestrationV2AppThread["lineage"],
): OrchestrationV2AppThread => ({
  id,
  projectId,
  title: id,
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  createdBy: "user",
  creationSource: "web",
  activeProviderThreadId: id === threadId ? providerThreadId : null,
  lineage,
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const appProviderThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver, nativeId: "native-thread-app", strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};

const app = {
  attachmentId: "thread-app-00000000-0000-0000-0000-000000000000-html",
  server: "weather",
  tool: "get_weather",
  resourceUri: "ui://weather/dashboard",
};

const appItem = (output: unknown, toolName = "weather.get_weather"): OrchestrationV2TurnItem => ({
  id: itemId,
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: null,
  completedAt: null,
  updatedAt: now,
  type: "dynamic_tool",
  toolName,
  input: {},
  output,
});

const makeAdapter = (
  mcpApps?: ProviderAdapter.ProviderAdapterMcpApps,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input) => {
    const unsupported = () => Effect.die("unused in McpAppRequests.test");
    const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: input.modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      events: Stream.never,
      ensureThread: unsupported,
      resumeThread: unsupported,
      startTurn: unsupported,
      steerTurn: unsupported,
      interruptTurn: unsupported,
      respondToRuntimeRequest: unsupported,
      readThreadSnapshot: unsupported,
      rollbackThread: unsupported,
      forkThread: unsupported,
      ...(mcpApps === undefined ? {} : { mcpApps }),
    };
    return Effect.succeed(runtime);
  },
});

const makeLayer = (options?: { readonly mcpApps?: ProviderAdapter.ProviderAdapterMcpApps }) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest();
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDb),
  );
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "mcp-app-requests" },
    ProviderAdapterRegistry.layerFromAdapters([makeAdapter(options?.mcpApps)]),
    { databaseLayer: layerDb, runEffectWorker: false },
  );
  const layerThreads = ThreadManagementService.layer.pipe(
    Layer.provideMerge(layerCore),
    Layer.provide(
      LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
    ),
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
    Layer.provideMerge(layerSettings),
  );
  const layerModelContext = McpAppModelContext.layer.pipe(Layer.provide(layerDb));
  const layerRequests = McpAppRequests.layer.pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerThreads, layerModelContext)),
  );
  return Layer.mergeAll(layerCore, layerProjection, layerThreads, layerModelContext, layerRequests);
};

const seedAppThread = Effect.fn("seedAppThread")(function* (
  options: {
    readonly live?: boolean;
    readonly seedLineage?: boolean;
    readonly item?: OrchestrationV2TurnItem;
  } = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const putThread = (thread: OrchestrationV2AppThread) =>
    projections.apply({
      id: EventId.make(`event:thread:${thread.id}`),
      type: "thread.created",
      threadId: thread.id,
      occurredAt: now,
      payload: thread,
    });
  yield* putThread(
    makeAppThread(threadId, {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    }),
  );
  yield* projections.apply({
    id: EventId.make("event:provider-thread"),
    type: "provider-thread.updated",
    threadId,
    occurredAt: now,
    payload: appProviderThread,
  });
  yield* projections.apply({
    id: EventId.make("event:turn-item"),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: options.item ?? appItem({ t3McpApp: app }),
  });
  if (options.live !== false) {
    yield* providerSessions.open({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  if (options.seedLineage) {
    yield* putThread(
      makeAppThread(forkId, {
        parentThreadId: threadId,
        relationshipToParent: "fork",
        rootThreadId: threadId,
      }),
    );
    yield* putThread(
      makeAppThread(unrelatedId, {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: unrelatedId,
      }),
    );
    for (let depth = 1; depth <= 70; depth += 1) {
      yield* putThread(
        makeAppThread(deepForkId(depth), {
          parentThreadId: depth === 1 ? threadId : deepForkId(depth - 1),
          relationshipToParent: "fork",
          rootThreadId: threadId,
        }),
      );
    }
  }
});

const storedTextFor = (targetThreadId: ThreadId, targetItemId: TurnItemId) =>
  Effect.gen(function* () {
    const modelContext = yield* McpAppModelContext.McpAppModelContext;
    const entries = yield* modelContext.forThread(targetThreadId);
    return entries.find((entry) => entry.itemId === targetItemId)?.text;
  });

const reason = <A, R>(effect: Effect.Effect<A, McpAppRequestError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

describe("McpAppRequests", () => {
  const makeMcpApps = () => {
    const calls: Array<{ server: string; tool: string }> = [];
    const mcpApps: ProviderAdapter.ProviderAdapterMcpApps = {
      listTools: () =>
        Effect.succeed([
          { name: "refresh", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          {
            name: "model_only",
            inputSchema: { type: "object" },
            _meta: { ui: { visibility: ["model"] } },
          },
        ]),
      callTool: (input) =>
        Effect.sync(() => {
          calls.push({ server: input.server, tool: input.tool });
          return { content: [{ type: "text", text: "ok" }] };
        }),
      readResource: () => Effect.succeed({ contents: [] }),
    };
    return { calls, mcpApps };
  };

  it.effect("calls tools on the app's own server and reports their read-only hint", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const result = yield* requests.callTool({
        threadId,
        itemId,
        name: "refresh",
        arguments: {},
      });
      assert.deepEqual(result, { content: [{ type: "text", text: "ok" }] });
      assert.deepEqual(calls.at(-1), { server: "weather", tool: "refresh" });
      assert.deepEqual(yield* requests.toolInfo({ threadId, itemId, name: "refresh" }), {
        callable: true,
        readOnly: true,
        tool: {
          name: "refresh",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: true },
        },
      });
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect.each(["callTool", "readResource", "toolInfo", "updateModelContext"] as const)(
    "rechecks the MCP App allowlist on every %s request for a stored reference",
    (method) => {
      const { mcpApps } = makeMcpApps();
      const settings = ServerSettingsService.layerTest();
      return Effect.gen(function* () {
        yield* seedAppThread();
        const service = yield* ServerSettingsService;
        const requests = yield* McpAppRequests.McpAppRequests;
        const target = { threadId, itemId };
        const request = {
          callTool: requests.callTool({ ...target, name: "refresh", arguments: {} }),
          readResource: requests.readResource({ ...target, uri: app.resourceUri }),
          toolInfo: requests.toolInfo({ ...target, name: "refresh" }),
          updateModelContext: requests.updateModelContext({
            ...target,
            conversationThreadId: threadId,
          }),
        }[method].pipe(Effect.asVoid);
        yield* request;
        yield* service.updateSettings({ mcpAppAllowedServers: ["codemode"] });
        assert.equal(yield* reason(request), "not-an-app");
        yield* service.updateSettings({ mcpAppAllowedServers: [app.server] });
        yield* request;
      }).pipe(
        Effect.provide(
          makeLayer({ mcpApps }).pipe(
            Layer.provide(layerMcpAppServerPolicy),
            Layer.provideMerge(settings),
          ),
        ),
      );
    },
  );

  it.effect("keeps CodeMode calls within the mount without a policy hook", () => {
    const { mcpApps } = makeMcpApps();
    const gateway = { ...app, server: "codemode", tool: "mounted_weather" };
    const tools = [
      {
        name: gateway.tool,
        inputSchema: {},
        _meta: {
          ui: { resourceUri: app.resourceUri },
          "codemode/appToolNames": { get_weather: gateway.tool },
        },
      },
    ];
    return Effect.gen(function* () {
      yield* seedAppThread({ item: appItem({ t3McpApp: gateway }, "codemode.mounted_weather") });
      const requests = yield* McpAppRequests.McpAppRequests;
      const target = { threadId, itemId };
      assert.equal(
        yield* reason(requests.readResource({ ...target, uri: "ui://other/dashboard" })),
        "not-an-app",
      );
      assert.deepEqual(
        (yield* requests.toolInfo({ ...target, name: "get_weather" })).tool,
        tools[0],
      );
    }).pipe(
      Effect.provide(
        makeLayer({
          mcpApps: { ...mcpApps, listTools: () => Effect.succeed(tools) },
        }),
      ),
    );
  });

  it.effect("resolves CodeMode app calls within the originating mount", () => {
    const resourceUri = "ui://voice/ui%3A%2F%2Fvoice%2Fplayer";
    const names = {
      voice_open: "voice__voice_open",
      voice__voice_open: "local_collision",
      voice_conversation: "mounted_call",
      secret: "model_only",
    };
    const { calls, mcpApps } = makeMcpApps();
    const gateway = { ...app, server: "codemode", tool: names.voice_open, resourceUri };
    const metadata = { "codemode/appToolNames": names };
    const tools = [
      { name: "voice_conversation", inputSchema: {} },
      { name: names.voice_open, inputSchema: {}, _meta: { ...metadata, ui: { resourceUri } } },
      {
        name: names.voice_conversation,
        inputSchema: {},
        _meta: { ...metadata, ui: { visibility: ["app"] } },
      },
      {
        name: names.voice__voice_open,
        inputSchema: {},
        _meta: { ...metadata, ui: { visibility: ["app"] } },
      },
      {
        name: names.secret,
        inputSchema: {},
        _meta: { ...metadata, ui: { visibility: ["model"] } },
      },
    ];
    return Effect.gen(function* () {
      yield* seedAppThread({ item: appItem({ t3McpApp: gateway }, `codemode.${gateway.tool}`) });
      const requests = yield* McpAppRequests.McpAppRequests;
      const settings = yield* ServerSettingsService;
      const target = { threadId, itemId };
      const launch = requests.callTool({ ...target, name: "voice_conversation", arguments: {} });
      assert.deepEqual(
        (yield* requests.toolInfo({ ...target, name: gateway.tool, opener: true })).tool,
        tools[1],
      );
      assert.deepEqual(
        (yield* requests.toolInfo({ ...target, name: gateway.tool })).tool,
        tools[3],
      );
      yield* requests.callTool({ ...target, name: gateway.tool, arguments: {} });
      assert.deepEqual(calls.at(-1), { server: "codemode", tool: "local_collision" });
      assert.deepEqual(
        (yield* requests.toolInfo({ ...target, name: "voice_conversation" })).tool,
        tools[2],
      );
      yield* launch;
      assert.deepEqual(calls.at(-1), { server: "codemode", tool: "mounted_call" });
      const count = calls.length;
      assert.equal(
        yield* reason(requests.readResource({ ...target, uri: "ui://other/player" })),
        "not-an-app",
      );
      for (const name of ["mounted_call", "secret", "constructor"]) {
        assert.equal(
          yield* reason(requests.callTool({ ...target, name, arguments: {} })),
          "tool-not-callable",
        );
      }
      yield* settings.updateSettings({ mcpAppAllowedServers: ["codemode"] });
      assert.equal(yield* reason(launch), "not-an-app");
      yield* settings.updateSettings({ mcpAppAllowedServers: ["codemode", "voice"] });
      names.voice_conversation = "voice_conversation";
      assert.equal(yield* reason(launch), "tool-not-callable");
      names.voice_conversation = "mounted_call";
      tools.splice(1, 1);
      assert.equal(yield* reason(launch), "tool-not-callable");
      assert.equal(calls.length, count);
    }).pipe(
      Effect.provide(
        makeLayer({
          mcpApps: { ...mcpApps, listTools: () => Effect.succeed(tools) },
        }).pipe(
          Layer.provide(layerMcpAppServerPolicy),
          Layer.provideMerge(ServerSettingsService.layerTest()),
        ),
      ),
    );
  });

  it.effect("refuses tools hidden from apps or missing from the server", () => {
    const { calls, mcpApps } = makeMcpApps();
    return Effect.gen(function* () {
      yield* seedAppThread();
      const requests = yield* McpAppRequests.McpAppRequests;
      const before = calls.length;
      for (const name of ["model_only", "unknown"]) {
        assert.equal(
          yield* reason(requests.callTool({ threadId, itemId, name, arguments: {} })),
          "tool-not-callable",
        );
      }
      assert.equal(calls.length, before);
    }).pipe(Effect.provide(makeLayer({ mcpApps })));
  });

  it.effect("keeps each app's latest model context, without a live session", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false });
      const requests = yield* McpAppRequests.McpAppRequests;
      const own = { threadId, itemId, conversationThreadId: threadId };
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "  indented value  " }],
      });
      assert.equal(yield* storedTextFor(threadId, itemId), "  indented value  ");
      yield* requests.updateModelContext({
        ...own,
        content: [{ type: "text", text: "Filtered to overdue" }],
        structuredContent: { filter: "overdue" },
      });
      assert.equal(
        yield* storedTextFor(threadId, itemId),
        'Filtered to overdue\n{"filter":"overdue"}',
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({ ...own, content: [{ type: "image", data: "x" }] }),
        ),
        "unsupported-content",
      );
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            ...own,
            content: [{ type: "text", text: "表".repeat(6000) }],
          }),
        ),
        "request-failed",
      );
      yield* requests.updateModelContext(own);
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("stores a fork's model context under the fork, and refuses unrelated threads", () =>
    Effect.gen(function* () {
      yield* seedAppThread({ live: false, seedLineage: true });
      const requests = yield* McpAppRequests.McpAppRequests;
      const content = [{ type: "text", text: "Seen from the fork" }];
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: forkId,
        content,
      });
      assert.equal(yield* storedTextFor(forkId, itemId), "Seen from the fork");
      assert.isUndefined(yield* storedTextFor(threadId, itemId));
      assert.equal(
        yield* reason(
          requests.updateModelContext({
            threadId,
            itemId,
            conversationThreadId: unrelatedId,
            content,
          }),
        ),
        "not-an-app",
      );
      yield* requests.updateModelContext({
        threadId,
        itemId,
        conversationThreadId: deepForkId(70),
        content,
      });
      assert.equal(yield* storedTextFor(deepForkId(70), itemId), "Seen from the fork");
    }).pipe(Effect.provide(makeLayer())),
  );
});
