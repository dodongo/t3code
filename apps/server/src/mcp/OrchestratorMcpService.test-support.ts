import { freshDatabase } from "../../testkit/FreshDatabase.ts";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(freshDatabase),
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

export const parentThreadId = ThreadId.make("thread:mcp-providers-parent");
export const childThreadId = ThreadId.make("thread:mcp-providers-child");
export const parentRunId = RunId.make("run:mcp-providers-parent");
const parentNodeId = NodeId.make("node:mcp-providers-root");
export const taskId = NodeId.make("node:mcp-providers-task");
export const projectId = ProjectId.make("project:mcp-providers");
const codexInstanceId = ProviderInstanceId.make("codex");
export const antigravityInstanceId = ProviderInstanceId.make("antigravity");

export const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:mcp-providers"),
  requestNamespace: "provider-session:mcp-providers",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:mcp-providers",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

export const providerSnapshot = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model?: string;
  readonly enabled?: boolean;
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: input.driver,
  enabled: input.enabled ?? true,
  installed: input.enabled !== false,
  version: input.enabled === false ? null : "test",
  status: input.enabled === false ? "disabled" : "ready",
  auth: { status: input.enabled === false ? "unknown" : "authenticated" },
  ...(input.enabled === false ? { message: "Provider is disabled in T3 Code settings." } : {}),
  checkedAt: "2026-09-13T00:00:00.000Z",
  models:
    input.model === undefined
      ? []
      : [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

export const providerRegistryLayer = (providers: ReadonlyArray<ServerProvider>) =>
  Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(providers),
    refreshInstance: () => Effect.succeed(providers),
  });

export const adapterRegistryLayer = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
  Layer.succeed(
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
      list: Effect.fnUntraced(function* () {
        return yield* Effect.succeed(instanceIds);
      }),
      get: Effect.fnUntraced(function* (instanceId) {
        return yield* instanceIds.includes(instanceId)
          ? Effect.succeed({
              instanceId,
              driver: ProviderDriverKind.make(
                instanceId === antigravityInstanceId ? "antigravity" : "codex",
              ),
              supportsSkillDenyList: instanceId === antigravityInstanceId,
            } as unknown as ProviderAdapter.ProviderAdapter["Service"])
          : Effect.fail(
              new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
            );
      }),
    }),
  );

export const delegationUserWords = ["Delegate work."] as const;

export const delegationUserMessage = (threadId: ThreadId): OrchestrationV2ConversationMessage => {
  const now = DateTime.makeUnsafe("2026-09-13T00:00:00.000Z");
  return {
    id: MessageId.make(`message:${threadId}:delegate-work`),
    threadId,
    runId: null,
    nodeId: null,
    role: "user",
    text: delegationUserWords[0],
    createdBy: "user",
    creationSource: "web",
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
  };
};

export const mockDelegationTimeline = (threadId = parentThreadId) =>
  ({
    getTimelinePage: (sourceThreadId, { beforePosition }) => {
      if (sourceThreadId !== threadId || (beforePosition ?? 1) <= 0)
        return Effect.succeed({ items: [], totalItems: 0, hasEarlier: false, hasMore: false });
      const message = delegationUserMessage(sourceThreadId);
      const itemId = TurnItemId.make(`item:${message.id}`);
      return Effect.succeed({
        items: [
          {
            position: 0,
            sourceThreadId,
            sourceItemId: itemId,
            visibility: "local",
            item: {
              id: itemId,
              threadId: sourceThreadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: message.createdAt,
              completedAt: message.updatedAt,
              updatedAt: message.updatedAt,
              type: "user_message",
              createdBy: message.createdBy,
              creationSource: message.creationSource,
              inputIntent: "turn_start",
              messageId: message.id,
              text: message.text,
              attachments: message.attachments,
            },
          },
        ],
        totalItems: 1,
        hasEarlier: false,
        hasMore: false,
      });
    },
    getMessagesById: (sourceThreadId, ids) => {
      const message = delegationUserMessage(sourceThreadId);
      return Effect.succeed(
        new Map(
          sourceThreadId === threadId && ids.includes(message.id) ? [[message.id, message]] : [],
        ),
      );
    },
  }) satisfies Pick<ThreadManagementService["Service"], "getTimelinePage" | "getMessagesById">;

export const parentProjection = (
  subagents: ReadonlyArray<unknown>,
  modelSelection: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: unknown }>;
  } = { instanceId: codexInstanceId, model: "gpt-5.4" },
): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: parentThreadId,
      projectId,
      title: "MCP parent",
      createdBy: "user",
      creationSource: "web",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    runs: [
      {
        id: parentRunId,
        ordinal: 1,
        status: "running",
        rootNodeId: parentNodeId,
        providerInstanceId: codexInstanceId,
        modelSelection,
      },
    ],
    messages: [delegationUserMessage(parentThreadId)],
    contextTransfers: [],
    subagents,
  }) as unknown as OrchestrationV2ThreadProjection;

export const childProjection = {
  thread: { id: childThreadId, title: "Child" },
  runs: [],
  contextTransfers: [],
  messages: [],
  subagents: [],
  providerThreads: [],
  providerTurns: [],
  runtimeRequests: [],
  turnItems: [],
} as unknown as OrchestrationV2ThreadProjection;

export const driver = ProviderDriverKind.make("codex");
export const instanceId = ProviderInstanceId.make("codex");
export const modelSelection = { instanceId, model: "gpt-5.4" };
export const threadId = ThreadId.make("thread:mcp-stop");
export const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:mcp-stop"),
  requestNamespace: "client:mcp-stop",
  thread: undefined,
  client: { sessionId: "mcp-stop", label: "Claude Code", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

// A provider whose turns run until they are interrupted.
const codex = { instanceId, driver };
export const liveAdapter = ({
  instanceId,
  driver,
} = codex): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: Effect.fnUntraced(function* (input) {
    const now = yield* DateTime.now;
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    return {
      instanceId,
      driver,
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd ?? process.cwd(),
        model: modelSelection.model,
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      events: Stream.fromQueue(events),
      ensureThread: ({ threadId: appThreadId }) =>
        Effect.succeed({
          id: ProviderThreadId.make(`provider-thread:${appThreadId}`),
          driver,
          providerInstanceId: instanceId,
          providerSessionId: input.providerSessionId,
          appThreadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: `native:${appThreadId}`, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        }),
      resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
      startTurn: (turn) =>
        Queue.offer(events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
            providerThreadId: turn.providerThread.id,
            nodeId: turn.rootNodeId,
            runAttemptId: turn.attemptId,
            nativeTurnRef: null,
            ordinal: turn.providerTurnOrdinal,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        }).pipe(Effect.asVoid),
      steerTurn: () => Effect.die("unused"),
      interruptTurn: () => Effect.void,
      respondToRuntimeRequest: () => Effect.die("unused"),
      readThreadSnapshot: () => Effect.die("unused"),
      rollbackThread: () => Effect.die("unused"),
      forkThread: () => Effect.die("unused"),
    };
  }),
});
