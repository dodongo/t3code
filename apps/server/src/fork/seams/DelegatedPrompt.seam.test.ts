import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as ThreadHandoff from "../../peer/handoff/ThreadHandoff.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  TurnItemId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  OrchestratorMcpCapabilitiesResult,
  OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as LegacyV1ThreadImporter from "../../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { layerNoRepositoryGit } from "../../../testkit/NoRepositoryGit.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as CompletionWatch from "../CompletionWatch.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { ForkReadModel } from "../ReadModel.ts";
import * as TaskTime from "../mcp/taskTime.ts";
import { layerServerConfig } from "./server-config.test-support.ts";

const layerOrchestratorToolkit = McpHttpServer.layerOrchestratorToolkit.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
);

/** A task delegated here always has a local child thread. */
const localChild = (childThreadId: ThreadId | null): ThreadId => {
  if (childThreadId === null) throw new Error("expected a local delegated child");
  return childThreadId;
};

// Effect returns a declared tool failure as `isError` with its encoded payload
// as JSON text, never as `structuredContent`.

const parentThreadId = ThreadId.make("thread:mcp-orchestrator-parent");
const projectId = ProjectId.make("project:mcp-orchestrator");
const codexInstanceId = ProviderInstanceId.make("codex");
const codexModel = "gpt-5.4";
const parentPrompt = "Keep this parent turn\n   active while orchestration tools are tested.";
const userWords = ["Keep this parent turn active", "orchestration tools\nare tested."];
const userWordsSection =
  "User's words:\n> Keep this parent turn\n>    active\n\n> orchestration tools are tested.\n\n";
const delegatedPrompt = "Inspect the delegated API boundary and return the result.";
const decodeCapabilitiesResult = Schema.decodeUnknownEffect(OrchestratorMcpCapabilitiesResult);
const decodeDelegateTaskResult = Schema.decodeUnknownEffect(OrchestratorMcpDelegateTaskResult);
const decodeThreadSend = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);
const decodeToolFailure = Schema.decodeEffect(Schema.fromJsonString(OrchestratorMcpFailure));
const codexSelection = {
  instanceId: codexInstanceId,
  model: codexModel,
} satisfies ModelSelection;

function makeProviderSnapshot(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor>;
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [
      {
        slug: input.model,
        name: input.model,
        isCustom: false,
        capabilities:
          input.optionDescriptors === undefined
            ? null
            : { optionDescriptors: input.optionDescriptors },
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "orchestrator-mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const layerUnusedScheduledTaskStub = Layer.succeed(
  ScheduledTaskService.ScheduledTaskService,
  ScheduledTaskService.ScheduledTaskService.of({
    list: () => Effect.succeed({ tasks: [] }),
    find: () => Effect.die("unused in this test"),
    findSettled: () => Effect.die("unused in this test"),
    subscribeList: () => Stream.succeed({ tasks: [] }),
    upsert: () => Effect.die("ScheduledTaskService.upsert is unused in this test"),
    setEnabled: () => Effect.die("ScheduledTaskService.setEnabled is unused in this test"),
    delete: () => Effect.die("ScheduledTaskService.delete is unused in this test"),
    deleteForThread: () => Effect.die("unused in this test"),
    moveThreadTasks: () => Effect.die("unused in this test"),
    runNow: () => Effect.die("ScheduledTaskService.runNow is unused in this test"),
    rotateWebhookToken: () => Effect.die("unused in this test"),
    listWebhookDeliveries: () => Effect.die("unused in this test"),
    getWebhookDelivery: () => Effect.die("unused in this test"),
    triggerWebhook: () => Effect.die("unused in this test"),
  }),
);

describe("orchestrator MCP toolkit", () => {
  const scenarios = [
    "profile",
    "fork",
    "launch",
    "linked launch",
    "time limits",
    "fixed limit",
    "peer",
  ] as const;
  it.effect.each(scenarios)("delegate_task: %s", (scenario) =>
    Effect.gen(function* () {
      const cwd = "/repo/attached-caller-worktree";
      const pi = ProviderInstanceId.make("pi");
      const reviewer = ProviderInstanceId.make("pi-reviewer");
      const piDriver = ProviderDriverKind.make("pi");
      const model = "amazon-bedrock/openai-review-model";
      const providers = [
        makeProviderSnapshot({
          instanceId: codexInstanceId,
          driver: ProviderDriverKind.make("codex"),
          model: codexModel,
        }),
        makeProviderSnapshot({ instanceId: pi, driver: piDriver, model }),
        makeProviderSnapshot({ instanceId: reviewer, driver: piDriver, model }),
      ];
      const registry = ProviderAdapterRegistry.layerFromAdapters(
        providers.map(({ instanceId, driver }) => ({
          instanceId,
          driver,
          supportsSkillDenyList: driver === piDriver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () =>
            Effect.die("This test exercises committed commands before provider execution."),
        })),
      );
      const orchestration = ProviderReplayHarness.layerWithRegistry(
        { name: "mcp-delegation-profile", runtimePolicyOverride: { cwd } },
        registry,
        {
          databaseLayer: Sqlite.layerMemory,
          runEffectWorker: false,
          workspace: cwd,
          vcsProcessLayer: layerNoRepositoryGit,
        },
      );
      const settingsLayer = ServerSettings.layerTest({
        providerInstances: {
          [pi]: { driver: "pi", enabled: true },
          [reviewer]: { driver: "pi", enabled: true },
        },
        delegation: {
          providerByVendor: { openai: pi },
          profiles: {
            reviewer: {
              model: `openai:${model}`,
              providerInstanceId: reviewer,
              checkout: "shared",
              deniedSkills: ["private:skill", "git-work"],
              inheritContext: true,
            },
          },
        },
      });
      const threads = ThreadManagementService.layer.pipe(
        Layer.provideMerge(orchestration),
        Layer.provide(
          LegacyV1ThreadImporter.layer.pipe(
            Layer.provide(orchestration),
            Layer.provide(Sqlite.layerMemory),
          ),
        ),
        Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(Sqlite.layerMemory))),
        Layer.provideMerge(settingsLayer),
      );
      const layerTest = Layer.merge(
        layerOrchestratorToolkit,
        McpHttpServer.toolkitRegistration(TaskTime.toolkit, TaskTime.handlers).pipe(
          Layer.provide(Layer.merge(ForkReadModel.layer, ProjectionStore.layer)),
          Layer.provide(Sqlite.layerMemory),
        ),
      ).pipe(
        Layer.provide(Sqlite.layerMemory),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provideMerge(threads),
        Layer.provide(registry),
        Layer.provide(ProviderRegistryMock.layer(providers)),
        Layer.provide(layerUnusedScheduledTaskStub),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(
          Layer.mock(ProjectService.ProjectService)({
            getById: () => Effect.succeedNone,
            workspaceScanDirectory: Effect.succeed,
          }),
        ),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(CompletionWatch.noop),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        Layer.provide(Layer.mock(ThreadHandoff.ThreadHandoff)({})),
        Layer.provide(layerServerConfig),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("profile-parent-create"),
          threadId: parentThreadId,
          projectId,
          title: "Profile parent",
          modelSelection: codexSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: "attached-review",
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: scenario === "peer" ? "mobile" : "web",
          commandId: CommandId.make("profile-parent-start"),
          threadId: parentThreadId,
          messageId: MessageId.make("profile-parent-message"),
          text: parentPrompt,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const priorItem = parent.turnItems.find((item) => item.type === "user_message")!;
        const now = yield* DateTime.now;
        const invocation: McpInvocationContext.McpInvocationScope = {
          environmentId: EnvironmentId.make("local-profile-test"),
          requestNamespace: "profile-parent-session",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "profile-parent-session",
            providerInstanceId: codexInstanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const invoke = (name: string, args: Record<string, unknown>, scope = invocation) =>
          server
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, client),
            );
        const request = {
          task: delegatedPrompt,
          userWords,
          profile: "reviewer",
          clientRequestId: "profile-review",
        };
        if (scenario === "time limits" || scenario === "fixed limit") {
          const fixed = scenario === "fixed limit";
          const initialSeconds = fixed ? 900 : 215;
          const defaultSeconds = fixed ? 900 : 90;
          const followUpSeconds = fixed ? 900 : 240;
          const defaults = {
            model: `openai:${model}`,
            providerInstanceId: reviewer,
            checkout: "shared",
            deniedSkills: [],
          } as const;
          const providerInstances = { [reviewer]: { driver: piDriver, enabled: true } };
          for (const [index, options] of [
            { inheritContext: false },
            {},
            { timeLimitMinutes: 15 },
          ].entries()) {
            yield* settings.updateSettings({
              providerInstances,
              delegation: {
                providerByVendor: {},
                profiles: { reviewer: { ...defaults, ...options } },
              },
            });
            const taskOnly = yield* invoke("delegate_task", {
              ...request,
              clientRequestId: `task-only-${index}`,
            });
            expect(taskOnly.isError, JSON.stringify(taskOnly.content)).not.toBe(true);
            const spawned = yield* decodeDelegateTaskResult(taskOnly.structuredContent);
            const projection = yield* orchestrator.getThreadProjection(
              localChild(spawned.childThreadId),
            );
            expect(projection.messages.find((message) => message.role === "user")?.text).toBe(
              options.timeLimitMinutes === undefined
                ? `${userWordsSection}Task:\n${delegatedPrompt}`
                : `${userWordsSection}Task:\n${delegatedPrompt}\n\nTime limit: you have 15 minutes for this task. Plan to return your result before it runs out.`,
            );
          }
          yield* settings.updateSettings({
            providerInstances,
            delegation: {
              providerByVendor: {},
              timeLimit: { firstMessageText: "Return your work within {seconds} seconds." },
              profiles: {
                reviewer: {
                  ...defaults,
                  timeLimitMinutes: 3,
                  timeLimitMinutesByModel: { [model]: 1.5 },
                  ...(fixed ? { fixedTimeLimitMinutesByModel: { [model]: 15 } } : {}),
                },
              },
            },
          });
          const taskOnlyRequest = {
            ...request,
            clientRequestId: "timed-review",
            timeLimitSeconds: 215,
          };
          const taskOnly = yield* invoke("delegate_task", taskOnlyRequest);
          expect(taskOnly.isError, JSON.stringify(taskOnly.content)).not.toBe(true);
          const spawned = yield* decodeDelegateTaskResult(taskOnly.structuredContent);
          const childThreadId = localChild(spawned.childThreadId);
          const readTime = () =>
            invoke(
              "t3_task_time",
              {},
              {
                ...invocation,
                requestNamespace: "profile-child-session",
                thread: {
                  threadId: childThreadId,
                  providerSessionId: "profile-child-session",
                  providerInstanceId: reviewer,
                },
              },
            ).pipe(Effect.map((response) => response.structuredContent));
          yield* TestClock.adjust("11 seconds");
          expect(yield* readTime()).toEqual({
            task: { elapsedSeconds: 11, limitSeconds: initialSeconds },
          });
          const followUp = {
            threadId: childThreadId,
            message: `${userWordsSection}Task:\nCheck the revised request.`,
            mode: "queue",
            clientRequestId: "timed-follow-up",
          };
          const sent = yield* invoke("t3_thread_send", followUp);
          expect(sent.isError, JSON.stringify(sent.content)).not.toBe(true);
          const delivery = yield* decodeThreadSend(sent.structuredContent);
          const queued = (yield* orchestrator.getThreadProjection(childThreadId)).messages.find(
            (message) => message.id === delivery.messageId,
          );
          expect(queued?.timeLimitSeconds).toBe(defaultSeconds);
          expect(queued?.senderThreadId).toBe(parentThreadId);
          expect(queued?.text).toBe(
            `Return your work within ${defaultSeconds} seconds.\n\n${followUp.message}`,
          );
          yield* TestClock.adjust("3 seconds");
          expect(yield* readTime()).toEqual({
            task: { elapsedSeconds: 14, limitSeconds: initialSeconds },
          });

          const conflict = yield* invoke("t3_thread_send", {
            ...followUp,
            message: "Check the revised request.",
          });
          expect(conflict.isError).toBe(true);
          expect(conflict.content[0]).toMatchObject({
            text: expect.stringContaining("already used for a different message"),
          });
          const retriedSend = yield* invoke("t3_thread_send", followUp);
          expect(retriedSend.isError, JSON.stringify(retriedSend.content)).not.toBe(true);
          expect(yield* decodeThreadSend(retriedSend.structuredContent)).toEqual(delivery);
          yield* TestClock.adjust("1 second");
          expect(yield* readTime()).toEqual({
            task: { elapsedSeconds: 15, limitSeconds: initialSeconds },
          });
          const extended = { ...followUp, clientRequestId: "extended", timeLimitSeconds: 240 };
          const extension = yield* invoke("t3_thread_send", extended);
          expect(extension.isError).not.toBe(true);
          expect(yield* readTime()).toEqual({
            task: { elapsedSeconds: 15, limitSeconds: initialSeconds },
          });
          const { delegation } = yield* settings.getSettings;
          yield* settings.updateSettings({
            delegation: { ...delegation, timeLimit: { firstMessageText: "Changed notice." } },
          });
          yield* TestClock.adjust("1 second");
          yield* invoke("t3_thread_send", { ...extended, timeLimitSeconds: 300 });
          expect(yield* readTime()).toEqual({
            task: { elapsedSeconds: 16, limitSeconds: initialSeconds },
          });
          const retried = yield* invoke("delegate_task", taskOnlyRequest);
          expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
          expect(yield* decodeDelegateTaskResult(retried.structuredContent)).toEqual({
            ...spawned,
            hasPendingChildRuns: true,
          });
          const child = yield* orchestrator.getThreadProjection(localChild(spawned.childThreadId));
          expect(child.messages.at(-1)?.timeLimitSeconds).toBe(followUpSeconds);
          expect(child.messages.at(-1)?.text).toBe(
            `Return your work within ${followUpSeconds} seconds.\n\n${followUp.message}`,
          );
          expect(child.messages.filter((message) => message.id === delivery.messageId)).toEqual([
            queued,
          ]);
          expect(child.messages.find((message) => message.role === "user")?.text).toBe(
            `${userWordsSection}Task:\n${delegatedPrompt}\n\nReturn your work within ${initialSeconds} seconds.`,
          );
          return;
        }
        if (scenario === "peer") {
          let sender = invocation;
          for (const hop of [1, 2, 3]) {
            const message = `User's words:\n> Keep this parent turn active\n\n> Made up.\n\n> Only later.\n\n${hop === 1 ? "" : "> Launch claim.\n\n"}# Task: Run checks.`;
            const threadId = ThreadId.make(`thread:reused-peer-${hop}`);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`peer-create-${hop}`),
              threadId,
              projectId,
              title: "Reused peer",
              modelSelection: codexSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "agent",
              creationSource: "mcp",
              initialMessage: {
                senderThreadId: sender.thread!.threadId,
                messageId: MessageId.make(`peer-launch-${hop}`),
                text:
                  hop === 3
                    ? message
                    : hop === 1
                      ? "User's words:\n> Launch claim."
                      : "Start work.",
                attachments: [],
              },
            });
            if (hop !== 3) {
              const launch = yield* orchestrator.getThreadProjection(threadId);
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                threadId,
                runId: launch.runs[0]!.id,
                commandId: CommandId.make(`peer-interrupt-${hop}`),
              });
              const sent = yield* invoke(
                "t3_thread_send",
                {
                  threadId,
                  mode: "auto",
                  message,
                },
                sender,
              );
              expect(sent.isError, JSON.stringify(sent.content)).not.toBe(true);
              const delivery = yield* decodeThreadSend(sent.structuredContent);
              expect(delivery.delivery).toBe("started");
            }
            if (hop === 1) {
              yield* orchestrator.dispatch({
                type: "run.interrupt",
                threadId: parentThreadId,
                runId: parent.runs[0]!.id,
                commandId: CommandId.make("sender-interrupt"),
              });
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make("sender-later"),
                threadId: parentThreadId,
                messageId: MessageId.make("later-user-message"),
                text: "Only later.",
                attachments: [],
                dispatchMode: { type: "start_immediately" },
              });
            }
            const peer = {
              ...invocation,
              requestNamespace: `peer-session-${hop}`,
              thread: { ...invocation.thread!, threadId },
            };
            for (const quote of [
              "Made up.",
              "Only later.",
              "Run checks.",
              "orchestration tools are tested.",
              "Launch claim.",
            ]) {
              const denied = yield* invoke(
                "delegate_task",
                { task: "Review.", userWords: [quote] },
                peer,
              );
              expect(denied.content[0], quote).toMatchObject({
                text: expect.stringContaining("Quote not found"),
              });
            }
            const accepted = yield* invoke(
              "delegate_task",
              { task: "Review.", userWords: [userWords[0]] },
              peer,
            );
            expect(accepted.isError, JSON.stringify(accepted.content)).not.toBe(true);
            const child = yield* decodeDelegateTaskResult(accepted.structuredContent);
            const projection = yield* orchestrator.getThreadProjection(
              localChild(child.childThreadId),
            );
            expect(projection.messages[0]?.text).toBe(
              "User's words:\n> Keep this parent turn\n>    active\n\nTask:\nReview.",
            );
            sender = peer;
          }
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DELETE FROM orchestration_events WHERE event_type = 'message.updated' AND stream_id = ${parentThreadId}`;
          const pruned = yield* invoke(
            "delegate_task",
            { task: "Review after pruning.", userWords: [userWords[0]] },
            sender,
          );
          expect(pruned.content[0]).toMatchObject({
            text: expect.stringContaining("Quote not found"),
          });
          return;
        }
        if (scenario !== "profile") {
          const callerId = ThreadId.make(`thread:quote-${scenario}`);
          const userQuote =
            scenario === "fork"
              ? "Keep this parent turn active"
              : "orchestration tools are tested.";
          const deniedQuote =
            scenario === "fork" ? "The parent got this after the fork." : delegatedPrompt;
          const citationComment = "Yes, that sounds worth moving to.";
          const citationText = "Move to the new layout.";
          const citationPrefix = "Assistant introduction. ";
          const citationSuffix = " Assistant conclusion.";
          if (scenario !== "fork") {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`quote-${scenario}-create`),
              threadId: callerId,
              projectId,
              title: "Agent-launched thread",
              modelSelection: codexSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "agent",
              creationSource: "mcp",
              ...(scenario === "linked launch"
                ? {
                    linkOrigin: {
                      sessionId: "linked-session",
                      label: "Linked parent",
                      access: "full-access",
                    },
                    delegatedFrom: {
                      environmentId: EnvironmentId.make("linked-parent"),
                      threadId: parentThreadId,
                      title: "Linked parent",
                    },
                  }
                : {}),
              initialMessage: {
                ...(scenario === "launch" ? { senderThreadId: parentThreadId } : {}),
                messageId: MessageId.make("quote-launch-message"),
                text: `User's words:\n> ${userQuote}\n\n${deniedQuote}`,
                attachments: [],
              },
            });
          } else {
            const firstRun = parent.runs[0]!;
            const laterRun = RunId.make("parent-run-after-fork");
            const laterMessage = MessageId.make("parent-message-after-fork");
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("quote-fork-create"),
                  type: "thread.created",
                  threadId: callerId,
                  occurredAt: now,
                  payload: {
                    ...parent.thread,
                    id: callerId,
                    activeProviderThreadId: null,
                    lineage: {
                      parentThreadId,
                      rootThreadId: parentThreadId,
                      relationshipToParent: "fork",
                    },
                    forkedFrom: { type: "run", threadId: parentThreadId, runId: firstRun.id },
                  },
                },
                {
                  id: EventId.make("quote-fork-later-run"),
                  type: "run.created",
                  threadId: parentThreadId,
                  occurredAt: now,
                  payload: {
                    ...firstRun,
                    id: laterRun,
                    ordinal: firstRun.ordinal + 1,
                    userMessageId: laterMessage,
                  },
                },
                {
                  id: EventId.make("quote-fork-later-message"),
                  type: "message.updated",
                  threadId: parentThreadId,
                  occurredAt: now,
                  payload: {
                    ...parent.messages[0]!,
                    id: laterMessage,
                    runId: laterRun,
                    text: deniedQuote,
                  },
                },
                {
                  id: EventId.make("quote-fork-later-item"),
                  type: "turn-item.updated",
                  threadId: parentThreadId,
                  occurredAt: now,
                  payload: {
                    ...priorItem,
                    id: TurnItemId.make("quote-fork-later-item"),
                    runId: laterRun,
                    messageId: laterMessage,
                    text: deniedQuote,
                  },
                },
              ],
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("quote-fork-start"),
              threadId: callerId,
              messageId: MessageId.make("quote-fork-start-message"),
              text: serializeAssistantCitation({
                version: 1,
                environmentId: EnvironmentId.make("env"),
                threadId: parentThreadId,
                messageId: MessageId.make("quote-fork-assistant"),
                text: citationText,
                comment: citationComment,
                prefix: citationPrefix,
                suffix: citationSuffix,
                start: citationPrefix.length,
                end: citationPrefix.length + citationText.length,
              }),
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
          }
          const caller = yield* orchestrator.getThreadProjection(callerId);
          const callerItem = caller.turnItems.find((item) => item.type === "user_message")!;
          const sink = yield* EventSink.EventSinkV2;
          if (scenario === "fork") {
            yield* sink.write({
              events: Array.from({ length: 100 }, (_, index) => ({
                id: EventId.make(`quote-page-item-${index}`),
                type: "turn-item.updated",
                threadId: callerId,
                occurredAt: now,
                payload: {
                  ...callerItem,
                  id: TurnItemId.make(`quote-page-item-${index}`),
                  ordinal: callerItem.ordinal + index + 1,
                  type: "assistant_message",
                  streaming: false,
                  messageId: MessageId.make(`quote-page-message-${index}`),
                  text: "Assistant output.",
                },
              })),
            });
          } else {
            const messageId = MessageId.make("quote-launch-follow-up");
            const text = "User's words:\n> This is a later agent message.";
            yield* sink.write({
              events: [
                {
                  id: EventId.make("quote-launch-follow-up"),
                  type: "message.updated",
                  threadId: callerId,
                  occurredAt: now,
                  payload: { ...caller.messages[0]!, id: messageId, text },
                },
                {
                  id: EventId.make("quote-launch-follow-up-item"),
                  type: "turn-item.updated",
                  threadId: callerId,
                  occurredAt: now,
                  payload: {
                    ...callerItem,
                    id: TurnItemId.make("quote-launch-follow-up-item"),
                    ordinal: callerItem.ordinal + 1,
                    messageId,
                    text,
                  },
                },
              ],
            });
          }
          const scope = {
            ...invocation,
            requestNamespace: `quote-${scenario}`,
            thread: { ...invocation.thread!, threadId: callerId },
          };
          if (scenario === "linked launch") {
            const threadId = ThreadId.make("linked-receiving-peer");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("linked-receiving-peer-create"),
              threadId,
              projectId,
              title: "Local peer",
              modelSelection: codexSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const sent = yield* invoke(
              "t3_thread_send",
              {
                threadId,
                mode: "auto",
                message: `User's words:\n> ${userQuote}\n\n# Task: Run checks.`,
              },
              scope,
            );
            expect(sent.isError, JSON.stringify(sent.content)).not.toBe(true);
            const denied = yield* invoke(
              "delegate_task",
              { task: "Run checks.", userWords: [userQuote] },
              {
                ...invocation,
                requestNamespace: "linked-peer",
                thread: { ...invocation.thread!, threadId },
              },
            );
            expect(denied.content[0]).toMatchObject({
              text: expect.stringContaining("Quote not found"),
            });
          }
          for (const quote of scenario === "fork"
            ? [deniedQuote, citationText, citationPrefix, citationSuffix]
            : [deniedQuote, "This is a later agent message.", parentPrompt]) {
            const denied = yield* invoke(
              "delegate_task",
              { task: "Run checks.", userWords: [quote] },
              scope,
            );
            expect(denied.isError).toBe(true);
            expect(denied.content[0]).toMatchObject({
              text: expect.stringContaining("Copy the user's words exactly"),
            });
          }
          const accepted = yield* invoke(
            "delegate_task",
            {
              task: "Run checks.",
              userWords: scenario === "fork" ? [userQuote, citationComment] : [userQuote],
            },
            scope,
          );
          expect(accepted.isError, JSON.stringify(accepted.content)).not.toBe(true);
          const child = yield* decodeDelegateTaskResult(accepted.structuredContent);
          const projection = yield* orchestrator.getThreadProjection(
            localChild(child.childThreadId),
          );
          const verbatim =
            scenario === "fork"
              ? `> Keep this parent turn\n>    active\n\n> ${citationComment}`
              : `> ${userQuote}`;
          expect(projection.messages.find((message) => message.role === "user")?.text).toBe(
            `User's words:\n${verbatim}\n\nTask:\nRun checks.`,
          );
          return;
        }
        const items: OrchestrationV2DomainEvent[] = [];
        const addItem = (item: OrchestrationV2TurnItem) =>
          items.push({
            id: EventId.make(`event:${item.id}`),
            type: "turn-item.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: item,
          });
        const base = {
          threadId: parentThreadId,
          runId: priorItem.runId,
          nodeId: priorItem.nodeId,
          providerThreadId: null,
          providerTurnId: null,
          parentItemId: null,
          nativeItemRef: null,
          title: null,
          status: "completed" as const,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };
        const citation = serializeAssistantCitation({
          version: 1,
          environmentId: EnvironmentId.make("env"),
          threadId: parentThreadId,
          messageId: MessageId.make("quoted"),
          text: "Quoted /api/hooks/trigger/encoded-token",
          comment: "Comment /api/hooks/trigger/comment-token",
          prefix: "/api/hooks/trigger/prefix-token",
          suffix: "/api/hooks/trigger/suffix-token",
          start: 0,
          end: 39,
        });
        const imageContextId = toComposerContextId("private-image-id");
        const imageLink = formatComposerContextReference({
          kind: "image",
          contextId: imageContextId,
          label: "/private/inline-image.jpg",
        });
        const fileLink = formatComposerContextReference({
          kind: "file",
          contextId: toComposerContextId("private-inline-file-id"),
          label: "/private/inline-file.txt",
        });
        for (const [index, summary] of [
          "Older summary",
          `Latest summary ${citation}`,
          undefined,
        ].entries()) {
          addItem({
            ...base,
            id: TurnItemId.make(`compaction-${index}`),
            ordinal: priorItem.ordinal + index + 1,
            type: "compaction",
            driver: ProviderDriverKind.make("codex"),
            ...(summary === undefined ? {} : { summary }),
          });
        }
        const addMessage = (
          role: "user" | "assistant" | "system",
          index: number,
          text: string,
          attachments: OrchestrationV2ConversationMessage["attachments"] = [],
          context?: OrchestrationV2ConversationMessage["context"],
        ) => {
          const messageId = MessageId.make(`context-message-${index}`);
          const createdBy = role === "assistant" ? "agent" : role;
          const creationSource = role === "user" ? "web" : "server";
          items.push({
            id: EventId.make(`event:${messageId}`),
            type: "message.updated",
            threadId: parentThreadId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId: parentThreadId,
              runId: base.runId,
              nodeId: base.nodeId,
              role,
              text,
              attachments,
              ...(context === undefined ? {} : { context }),
              createdBy,
              creationSource,
              streaming: false,
              createdAt: now,
              updatedAt: now,
            },
          });
          addItem({
            ...base,
            id: TurnItemId.make(`context-turn-item-${index}`),
            ordinal: priorItem.ordinal + index,
            ...(role === "user"
              ? { type: "user_message", createdBy, creationSource, inputIntent: "turn_start" }
              : { type: "assistant_message", streaming: false }),
            messageId,
            text,
            attachments,
          });
        };
        addMessage(
          "user",
          4,
          `Visible user text ${imageLink} ${fileLink}`,
          [
            {
              id: "test-image",
              type: "image",
              name: "private-image.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 1,
            },
            {
              id: "test-file",
              type: "file",
              name: "private-file.txt",
              mimeType: "text/plain",
              sizeBytes: 1,
            },
          ],
          {
            version: 1,
            records: [
              {
                version: 1,
                kind: "image",
                contextId: imageContextId,
                label: "private-image",
                attachmentId: "test-image",
                name: "private-image.jpg",
                mimeType: "image/jpeg",
                sizeBytes: 1,
              },
            ],
          },
        );
        addMessage("system", 5, "Hidden system text");
        addMessage(
          "assistant",
          6,
          `Visible assistant text /api/hooks/trigger/secret-token ![synthetic alt](data:image/png;base64,c3ludGhldGlj) ${citation}`,
        );
        addItem({
          ...base,
          id: TurnItemId.make("delegation-tool-output"),
          ordinal: priorItem.ordinal + 7,
          type: "dynamic_tool",
          toolName: "test",
          input: "Hidden tool input",
          output: "Hidden tool output",
        });
        addItem({
          ...base,
          id: TurnItemId.make("failed-compaction"),
          ordinal: priorItem.ordinal + 8,
          type: "compaction",
          driver: ProviderDriverKind.make("codex"),
          status: "failed",
          summary: "Compaction error text",
        });
        yield* (yield* EventSink.EventSinkV2).write({ events: items });
        const capabilityCall = yield* invoke("orchestrator_capabilities", {
          profile: "reviewer",
        });
        const capabilities = yield* decodeCapabilitiesResult(capabilityCall.structuredContent);
        expect(capabilities.profiles).toEqual([
          {
            name: "reviewer",
            model: `openai:${model}`,
            providerInstanceId: reviewer,
            checkout: "shared",
            options: {},
            deniedSkillCount: 2,
            deniedSkills: ["private:skill", "git-work"],
            canRunChildTask: true,
            constraints: [],
          },
        ]);
        const linkedCall = yield* invoke(
          "orchestrator_capabilities",
          {},
          {
            ...invocation,
            thread: undefined,
            client: {
              sessionId: "peer-test",
              label: "Peer",
              access: "approval-required",
              linked: true,
            },
          },
        );
        const linked = yield* decodeCapabilitiesResult(linkedCall.structuredContent);
        expect(linked.profiles).toBeUndefined();
        expect(linked.providerByVendor).toBeUndefined();
        expect(linked.providers.map(({ providerInstanceId }) => providerInstanceId)).toContain(
          reviewer,
        );

        const parentSequence = yield* orchestrator.getThreadEventSequence(parentThreadId);
        const threadCount = yield* orchestrator.countThreads();
        for (const [quote, profile] of [
          ["An instruction no user gave.", "reviewer"],
          ["keep this parent turn", undefined],
          ["orchestration tools are tested!", undefined],
          ["Visible assistant text", undefined],
          ["Hidden system text", undefined],
        ]) {
          const refused = yield* invoke("delegate_task", {
            task: delegatedPrompt,
            userWords: ["Keep this parent turn", quote, "Another missing quote."],
            ...(profile === undefined ? {} : { profile }),
          });
          expect(refused.isError).toBe(true);
          const content = refused.content[0];
          if (content?.type !== "text") throw new Error("Expected a tool failure");
          const failure = yield* decodeToolFailure(content.text);
          expect(failure.code).toBe("invalid_request");
          expect(failure.message).toContain(quote);
          expect(failure.message).toContain("Copy the user's words exactly");
          expect(failure.message).not.toContain("Another missing quote.");
          expect(yield* orchestrator.getThreadEventSequence(parentThreadId)).toBe(parentSequence);
          expect(yield* orchestrator.listAppOwnedChildThreadIds(parentThreadId)).toEqual([]);
          expect(yield* orchestrator.countThreads()).toBe(threadCount);
        }

        const oversized = yield* invoke("delegate_task", {
          task: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
          userWords: ["Keep this parent turn"],
        });
        expect(oversized.isError).toBe(true);
        expect(oversized.content[0]).toMatchObject({
          text: expect.stringContaining("exceed the child message limit"),
        });
        expect(yield* orchestrator.getThreadEventSequence(parentThreadId)).toBe(parentSequence);
        expect(yield* orchestrator.countThreads()).toBe(threadCount);

        const contradictory = yield* invoke("delegate_task", {
          userWords,
          task: delegatedPrompt,
          profile: "reviewer",
          target: { providerInstanceId: reviewer },
        });
        expect(contradictory.isError).toBe(true);
        const failureText = contradictory.content[0];
        if (failureText?.type !== "text") throw new Error("Expected a tool failure");
        const failure = yield* decodeToolFailure(failureText.text);
        expect(failure.code).toBe("invalid_request");

        const start = yield* invoke("delegate_task", request);
        expect(start.isError, JSON.stringify(start.content)).not.toBe(true);
        const started = yield* decodeDelegateTaskResult(start.structuredContent);
        expect(started).toMatchObject({
          providerInstanceId: reviewer,
          model,
        });
        const child = yield* orchestrator.getThreadProjection(localChild(started.childThreadId));
        expect(child.thread).toMatchObject({
          modelSelection: { instanceId: reviewer, model },
          worktreePath: cwd,
          branch: "attached-review",
          runtimeMode: "approval-required",
        });
        expect(child.runs[0]?.providerInstanceId).toBe(reviewer);
        expect(child.runs[0]?.workspacePreparation).toBeUndefined();
        const childText = child.messages.find((message) => message.role === "user")?.text;
        expect(childText?.startsWith(`${userWordsSection}Caller conversation`)).toBe(true);
        expect(childText).toContain(
          "Compaction summary:\nLatest summary Quoted /api/hooks/trigger/[withheld]\n" +
            "Comment: Comment /api/hooks/trigger/[withheld]\n\n" +
            "User: Visible user text [Image omitted] [Attachment omitted]\n[Attachment omitted]",
        );
        expect(childText?.match(/\[Image omitted\]/g)).toHaveLength(2);
        expect(childText).toContain(
          "Assistant: Visible assistant text /api/hooks/trigger/[withheld] [Image omitted] Quoted /api/hooks/trigger/[withheld]",
        );
        expect(childText).toContain("Comment: Comment /api/hooks/trigger/[withheld]");
        expect(childText).toMatch(/Task:\n/);
        expect(childText?.endsWith(delegatedPrompt)).toBe(true);
        for (const excluded of [
          parentPrompt,
          "Older summary",
          "Hidden system text",
          "Hidden tool",
          "Compaction error text",
          "private-image.jpg",
          "private-file.txt",
          "secret-token",
          "encoded-token",
          "c3ludGhldGlj",
          "synthetic alt",
          "comment-token",
          "prefix-token",
          "suffix-token",
          "inline-file",
          "inline-image",
          "private-image-id",
          "t3-citation:",
          "t3-context:",
        ]) {
          expect(childText).not.toContain(excluded);
          expect(expandAssistantCitationsForProvider(childText!)).not.toContain(excluded);
        }
        const delegatedParent = yield* orchestrator.getThreadProjection(parentThreadId);
        expect(delegatedParent.subagents[0]?.prompt).toBe(delegatedPrompt);
        expect(delegatedParent.turnItems.find((item) => item.type === "subagent")).toMatchObject({
          prompt: delegatedPrompt,
        });

        yield* settings.updateSettings({
          delegation: { providerByVendor: {}, profiles: {} },
          providerInstances: {},
        });
        const retry = yield* invoke("delegate_task", request);
        const replayed = yield* decodeDelegateTaskResult(retry.structuredContent);
        expect(replayed).toEqual(started);
        const invalidRetry = yield* invoke("delegate_task", {
          ...request,
          userWords: ["Not in this thread."],
        });
        expect(invalidRetry.isError).toBe(true);
        expect(invalidRetry.content[0]).toMatchObject({
          text: expect.stringContaining("Copy the user's words exactly"),
        });
        expect(
          (yield* orchestrator.getThreadProjection(localChild(replayed.childThreadId))).messages
            .filter((message) => message.role === "user")
            .map((message) => message.text),
        ).toEqual([childText]);
        expect((yield* orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
        yield* settings.updateSettings({
          providerInstances: { [reviewer]: { driver: piDriver, enabled: true } },
        });
        const childThreadId = localChild(started.childThreadId);
        const childScope: McpInvocationContext.McpInvocationScope = {
          ...invocation,
          requestNamespace: "profile-child-session",
          thread: {
            threadId: childThreadId,
            providerSessionId: "profile-child-session",
            providerInstanceId: reviewer,
          },
        };
        const nestedRequest = {
          task: "> Invented quote\nCheck the API.",
          userWords: ["Keep this parent turn"],
        };
        for (const quote of [parentPrompt, delegatedPrompt]) {
          const unforwarded = yield* invoke(
            "delegate_task",
            { ...nestedRequest, userWords: [quote] },
            childScope,
          );
          expect(unforwarded.isError).toBe(true);
        }
        expect(yield* orchestrator.listAppOwnedChildThreadIds(childThreadId)).toEqual([]);
        const nestedCall = yield* invoke("delegate_task", nestedRequest, childScope);
        expect(nestedCall.isError, JSON.stringify(nestedCall.content)).not.toBe(true);
        const nested = yield* decodeDelegateTaskResult(nestedCall.structuredContent);
        const grandchild = yield* orchestrator.getThreadProjection(
          localChild(nested.childThreadId),
        );
        expect(grandchild.messages.find((message) => message.role === "user")?.text).toBe(
          "User's words:\n> Keep this parent turn\n\nTask:\n> Invented quote\nCheck the API.",
        );
        const grandchildScope: McpInvocationContext.McpInvocationScope = {
          ...childScope,
          requestNamespace: "profile-grandchild-session",
          thread: {
            threadId: localChild(nested.childThreadId),
            providerSessionId: "profile-grandchild-session",
            providerInstanceId: reviewer,
          },
        };
        const invented = yield* invoke(
          "delegate_task",
          { task: "Check again.", userWords: ["Invented quote"] },
          grandchildScope,
        );
        expect(invented.isError).toBe(true);
        expect(invented.content[0]).toMatchObject({
          text: expect.stringContaining("Quote not found"),
        });
        const forwarded = yield* invoke(
          "delegate_task",
          { task: "Check again.", userWords: ["Keep this parent turn"] },
          grandchildScope,
        );
        expect(forwarded.isError, JSON.stringify(forwarded.content)).not.toBe(true);
      }).pipe(Effect.provide(Layer.merge(layerTest, Sqlite.layerMemory)));
    }),
  );
});
