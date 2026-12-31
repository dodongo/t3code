import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendResult,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { realTest } from "../../testkit/realTest.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { layerNoRepositoryGit } from "../../testkit/NoRepositoryGit.ts";
import {
  makeProviderSession,
  makeProviderThread,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { AntigravityProviderCapabilities } from "../provider/acp/AntigravityConfig.ts";
import * as CompletionWatchService from "./CompletionWatch.ts";
import { CompletionWatch, CompletionWatchTiming } from "./CompletionWatch.ts";

const environmentId = EnvironmentId.make("env-completion-watch-int");
const projectId = ProjectId.make("project-completion-watch-int");

interface HarnessProfile {
  readonly name: "codex" | "claude" | "pi" | "antigravity";
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly reportsSteerAcceptance: boolean;
  readonly supportsSteerReceipts: boolean;
}

const HARNESS_PROFILES: Record<HarnessProfile["name"], HarnessProfile> = {
  codex: {
    name: "codex",
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    model: "gpt-5",
    capabilities: CodexProviderCapabilities,
    reportsSteerAcceptance: true,
    supportsSteerReceipts: true,
  },
  claude: {
    name: "claude",
    instanceId: ProviderInstanceId.make("claude"),
    driver: ProviderDriverKind.make("claudeAgent"),
    model: "claude-opus-4-6",
    capabilities: ClaudeProviderCapabilities,
    reportsSteerAcceptance: true,
    supportsSteerReceipts: false,
  },
  pi: {
    name: "pi",
    instanceId: ProviderInstanceId.make("pi"),
    driver: ProviderDriverKind.make("pi"),
    model: "claude-opus-4-6",
    capabilities: {
      ...ClaudeProviderCapabilities,
      turns: {
        ...ClaudeProviderCapabilities.turns,
        supportsActiveSteering: true,
        supportsSteeringByInterruptRestart: false,
        supportsQueuedMessages: true,
      },
    },
    reportsSteerAcceptance: false,
    supportsSteerReceipts: false,
  },
  antigravity: {
    name: "antigravity",
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
    model: "gemini-3-pro",
    capabilities: AntigravityProviderCapabilities,
    reportsSteerAcceptance: false,
    supportsSteerReceipts: false,
  },
};

interface RecordedTurn {
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: ProviderTurnId;
  readonly complete: Effect.Effect<void>;
}

interface RecordedSteer {
  readonly threadId: ThreadId;
  readonly text: string;
}

const makeHarnessAdapter = (profile: HarnessProfile) => {
  const turns: RecordedTurn[] = [];
  const steers: RecordedSteer[] = [];
  const interrupts: ProviderTurnId[] = [];
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: profile.instanceId,
    driver: profile.driver,
    getCapabilities: () => Effect.succeed(profile.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId: profile.instanceId,
          driver: profile.driver,
          providerSessionId: input.providerSessionId,
          ...(profile.reportsSteerAcceptance ? { reportsSteerAcceptance: true } : {}),
          ...(profile.supportsSteerReceipts ? { supportsSteerReceipts: true as const } : {}),
          providerSession: makeProviderSession(input.providerSessionId, now, {
            driver: profile.driver,
            providerInstanceId: profile.instanceId,
            cwd: process.cwd(),
            model: profile.model,
            capabilities: profile.capabilities,
          }),
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed(
              makeProviderThread(
                threadId,
                ProviderThreadId.make(`provider-thread:${profile.name}:${threadId}`),
                now,
                {
                  driver: profile.driver,
                  providerInstanceId: profile.instanceId,
                  providerSessionId: input.providerSessionId,
                  nativeThreadRef: {
                    driver: profile.driver,
                    nativeId: `native:${profile.name}:${threadId}`,
                    strength: "strong",
                  },
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                },
              ),
            ),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
              const emitTurn = (status: "running" | "completed") =>
                Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver: profile.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: {
                      driver: profile.driver,
                      nativeId: `native-turn:${turn.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turn.providerTurnOrdinal,
                    status,
                    startedAt: now,
                    completedAt: status === "completed" ? now : null,
                  },
                });
              turns.push({
                turn,
                providerTurnId,
                complete: emitTurn("completed").pipe(
                  Effect.andThen(
                    Queue.offer(events, {
                      type: "turn.terminal",
                      driver: profile.driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId,
                      runOrdinal: turn.runOrdinal,
                      status: "completed",
                      failure: null,
                      threadDisposition: "reusable",
                    }),
                  ),
                ),
              });
              yield* emitTurn("running");
            }),
          steerTurn: (input) =>
            Effect.sync(() => {
              steers.push({ threadId: input.threadId, text: input.message.text });
            }),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupts.push(providerTurnId);
            }),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return { adapter, turns, steers, interrupts };
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "completion-watch-integration-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "completion-watch-integration-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const threadShellFor = (id: ThreadId, profile: HarnessProfile): OrchestrationV2ThreadShell => ({
  ...liveThreadShell(id, { activeRunId: null }),
  projectId,
  providerInstanceId: profile.instanceId,
  modelSelection: { instanceId: profile.instanceId, model: profile.model },
});

const callerScopeFor = (
  callerId: ThreadId,
  profile: HarnessProfile,
  providerSessionId: string | null,
): McpInvocationContext.McpInvocationScope => {
  assert.isNotNull(providerSessionId);
  return {
    environmentId,
    requestNamespace: `caller:${callerId}`,
    thread: {
      threadId: callerId,
      providerSessionId,
      providerInstanceId: profile.instanceId,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };
};

const watchEvent = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  predicate: (event: OrchestrationV2DomainEvent) => boolean,
) =>
  orchestrator.streamDomainEvents.pipe(
    Stream.filter(predicate),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );

const startTurnOn = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threads: ThreadManagement.ThreadManagementService["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  turns: ReadonlyArray<RecordedTurn>,
  threadId: ThreadId,
  tag: string,
) =>
  Effect.gen(function* () {
    const before = turns.length;
    const running = yield* watchEvent(
      orchestrator,
      (event) =>
        event.threadId === threadId &&
        event.type === "provider-turn.updated" &&
        event.payload.status === "running",
    );
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${tag}`),
      threadId,
      messageId: MessageId.make(`msg:${tag}`),
      text: `Work: ${tag}`,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    yield* worker.drain();
    const started = turns.slice(before).find((item) => item.turn.threadId === threadId);
    assert.isDefined(started);
    return started!;
  });

const completeTurnAndAwait = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  worker: EffectWorker.OrchestrationEffectWorkerV2["Service"],
  turn: RecordedTurn,
) =>
  Effect.gen(function* () {
    const done = yield* watchEvent(
      orchestrator,
      (event) =>
        event.threadId === turn.turn.threadId &&
        event.type === "run.updated" &&
        event.payload.id === turn.turn.runId &&
        event.payload.status === "completed",
    );
    yield* turn.complete;
    yield* Fiber.join(done);
    yield* worker.drain();
  });

const seedThreads = (shells: ReadonlyArray<OrchestrationV2ThreadShell>) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({
      events: shells.map((shell, index) =>
        threadCreatedEvent(`seed:cw-int:${index}:${shell.id}`, idleThreadProjection(shell).thread),
      ),
    });
  });

const sendWatchedToTarget = (options: {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly server: McpServer.McpServer["Service"];
  readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
  readonly turns: ReadonlyArray<RecordedTurn>;
  readonly callerId: ThreadId;
  readonly targetId: ThreadId;
  readonly profile: HarnessProfile;
  readonly callerSessionId: string | null;
  readonly message: string;
}) =>
  Effect.gen(function* () {
    const targetRunning = yield* watchEvent(
      options.orchestrator,
      (event) =>
        event.threadId === options.targetId &&
        event.type === "provider-turn.updated" &&
        event.payload.status === "running",
    );
    const sent = yield* options.server
      .callTool({
        name: "t3_thread_send",
        arguments: {
          threadId: options.targetId,
          message: options.message,
          notifyOnCompletion: true,
        },
      })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          callerScopeFor(options.callerId, options.profile, options.callerSessionId),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    assert.isFalse(sent.isError, JSON.stringify(sent.content));
    yield* options.worker.drain();
    yield* Fiber.join(targetRunning);
    const targetTurn = options.turns.find((item) => item.turn.threadId === options.targetId);
    assert.isDefined(targetTurn);
    return targetTurn!;
  });

const makeLayer = (options: {
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly environmentId?: EnvironmentId;
  readonly label?: string;
  readonly wrapPeerForwarding?: (
    base: PeerForwarding.PeerForwarding["Service"],
  ) => PeerForwarding.PeerForwarding["Service"];
  readonly databaseLayer?: Parameters<
    typeof McpToolkitSupport.makeMcpTestBaseLayer
  >[0] extends infer O
    ? O extends { readonly databaseLayer?: infer D }
      ? D
      : never
    : never;
}) => {
  const timingLayer = Layer.succeed(CompletionWatchTiming, {
    sweepMs: 30_000,
    localSliceMs: 1_000,
    remoteSliceMs: 1_000,
    retryMs: () => Effect.succeed(100),
  });
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-cw-int-",
    name: options.label ?? "cw-int",
    environmentDescriptor: {
      environmentId: options.environmentId ?? environmentId,
      label: options.label ?? "Local",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
    ...(options.databaseLayer === undefined ? {} : { databaseLayer: options.databaseLayer }),
    settings: {
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: {
            [HARNESS_PROFILES.codex.instanceId]: { enabled: true },
            [HARNESS_PROFILES.claude.instanceId]: { enabled: true },
            [HARNESS_PROFILES.pi.instanceId]: { enabled: true },
            [HARNESS_PROFILES.antigravity.instanceId]: { enabled: true },
          },
        },
      },
    },
    workspace: process.cwd(),
    vcsProcessLayer: layerNoRepositoryGit,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(options.adapters),
  }).pipe(Layer.provide(timingLayer));
  const withForwarding =
    options.wrapPeerForwarding === undefined
      ? base
      : Layer.fresh(CompletionWatchService.layer).pipe(
          Layer.provide(timingLayer),
          Layer.provideMerge(
            Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, options.wrapPeerForwarding),
            ).pipe(Layer.provideMerge(base)),
          ),
        );
  return McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(withForwarding),
  );
};

const sharedHarnesses = {
  codex: makeHarnessAdapter(HARNESS_PROFILES.codex),
  claude: makeHarnessAdapter(HARNESS_PROFILES.claude),
  pi: makeHarnessAdapter(HARNESS_PROFILES.pi),
  antigravity: makeHarnessAdapter(HARNESS_PROFILES.antigravity),
} as const;

const sharedLayer = Layer.mergeAll(
  makeLayer({
    adapters: [
      sharedHarnesses.codex.adapter,
      sharedHarnesses.claude.adapter,
      sharedHarnesses.pi.adapter,
      sharedHarnesses.antigravity.adapter,
    ],
  }),
).pipe(
  Layer.tap((context) =>
    CompletionWatch.pipe(
      Effect.flatMap((watches) => watches.start()),
      Effect.provide(context),
    ),
  ),
);

it.layer(sharedLayer)("cross-harness completion watches", (it) => {
  it.effect.each(["codex", "claude", "pi", "antigravity"] as const)(
    "wakes an idle %s caller when a watched t3_thread_send finishes",
    (profileName) =>
      Effect.gen(function* () {
        const profile = HARNESS_PROFILES[profileName];
        const harness = sharedHarnesses[profileName];
        const callerId = ThreadId.make(`caller-idle-${profileName}`);
        const targetId = ThreadId.make(`target-idle-${profileName}`);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* seedThreads([threadShellFor(callerId, profile), threadShellFor(targetId, profile)]);

        const callerTurn = yield* startTurnOn(
          orchestrator,
          threads,
          worker,
          harness.turns,
          callerId,
          `idle-caller-${profileName}`,
        );

        const targetTurn = yield* sendWatchedToTarget({
          orchestrator,
          server,
          worker,
          turns: harness.turns,
          callerId,
          targetId,
          profile,
          callerSessionId: callerTurn.turn.providerThread.providerSessionId,
          message: "Run verification",
        });

        // Caller finishes its own turn and goes idle before target completes.
        yield* completeTurnAndAwait(orchestrator, worker, callerTurn);

        const wakeDispatched = yield* watchEvent(
          orchestrator,
          (event) =>
            event.threadId === callerId &&
            event.type === "message.updated" &&
            event.payload.notification !== undefined,
        );
        yield* completeTurnAndAwait(orchestrator, worker, targetTurn);
        yield* Fiber.join(wakeDispatched);
        yield* worker.drain();

        const wakeTurn = harness.turns.find(
          (item) =>
            item.turn.threadId === callerId &&
            item.turn.message.text.includes("The thread you messaged"),
        );
        assert.isDefined(wakeTurn);
        assert.include(wakeTurn!.turn.message.text, "ended: completed");
        assert.include(wakeTurn!.turn.message.text, `t3_thread_read threadId ${targetId}`);
      }),
  );

  it.effect.each(["codex", "claude", "pi", "antigravity"] as const)(
    "delivers a completion wake to a busy %s caller without losing or interrupting its active turn",
    (profileName) =>
      Effect.gen(function* () {
        const profile = HARNESS_PROFILES[profileName];
        const harness = sharedHarnesses[profileName];
        const callerId = ThreadId.make(`caller-busy-${profileName}`);
        const targetId = ThreadId.make(`target-busy-${profileName}`);
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* seedThreads([threadShellFor(callerId, profile), threadShellFor(targetId, profile)]);

        const callerActiveTurn = yield* startTurnOn(
          orchestrator,
          threads,
          worker,
          harness.turns,
          callerId,
          `busy-caller-${profileName}`,
        );

        const targetTurn = yield* sendWatchedToTarget({
          orchestrator,
          server,
          worker,
          turns: harness.turns,
          callerId,
          targetId,
          profile,
          callerSessionId: callerActiveTurn.turn.providerThread.providerSessionId,
          message: "Run parallel check",
        });

        // Target completes while caller's active turn is STILL running.
        const wakeDispatched = yield* watchEvent(
          orchestrator,
          (event) =>
            event.threadId === callerId &&
            event.type === "message.updated" &&
            event.payload.notification !== undefined,
        );
        yield* completeTurnAndAwait(orchestrator, worker, targetTurn!);
        yield* Fiber.join(wakeDispatched);
        yield* worker.drain();

        // Active caller turn must NEVER be interrupted on any harness.
        assert.isEmpty(harness.interrupts.filter((id) => id === callerActiveTurn.providerTurnId));

        // Harnesses that report steer acceptance (codex, claude) may steer immediately;
        // others (pi, antigravity) queue cleanly behind the active turn.
        const steersForCaller = harness.steers.filter((item) => item.threadId === callerId);
        if (profile.reportsSteerAcceptance) {
          assert.equal(steersForCaller.length, 1);
          assert.include(steersForCaller[0]!.text, "The thread you messaged");
        } else {
          assert.isEmpty(steersForCaller);
        }

        // Finishing the active turn without reading a steer (or after queueing) must deliver
        // the completion notice as a follow-up turn on all four harnesses.
        const followUpCreated = yield* watchEvent(
          orchestrator,
          (event) =>
            event.threadId === callerId &&
            event.type === "run.updated" &&
            event.payload.id !== callerActiveTurn.turn.runId &&
            (event.payload.status === "starting" || event.payload.status === "running"),
        );
        yield* completeTurnAndAwait(orchestrator, worker, callerActiveTurn);
        yield* Fiber.join(followUpCreated);
        yield* worker.drain();
        assert.equal(
          harness.turns.filter(
            (item) =>
              item.turn.threadId === callerId &&
              item.turn.message.text.includes("The thread you messaged"),
          ).length,
          1,
        );
      }),
  );

  it.effect(
    "waits for an unread steer follow-up run before waking the caller on t3_thread_send",
    () =>
      Effect.gen(function* () {
        const profile = HARNESS_PROFILES.codex;
        const harness = sharedHarnesses.codex;
        const callerId = ThreadId.make("caller-unread-steer");
        const targetId = ThreadId.make("target-unread-steer");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const server = yield* McpServer.McpServer;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* seedThreads([threadShellFor(callerId, profile), threadShellFor(targetId, profile)]);

        const callerTurn = yield* startTurnOn(
          orchestrator,
          threads,
          worker,
          harness.turns,
          callerId,
          "unread-steer-caller",
        );
        const run1Turn = yield* startTurnOn(
          orchestrator,
          threads,
          worker,
          harness.turns,
          targetId,
          "unread-steer-target-run1",
        );

        // Caller steers target while run-1 is active, then goes idle.
        const sent = yield* server
          .callTool({
            name: "t3_thread_send",
            arguments: {
              threadId: targetId,
              message: "Follow-up check after run1",
              notifyOnCompletion: true,
            },
          })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              callerScopeFor(callerId, profile, callerTurn.turn.providerThread.providerSessionId),
            ),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        assert.isFalse(sent.isError, JSON.stringify(sent.content));
        assert.equal((sent.structuredContent as { readonly delivery: string }).delivery, "steered");
        yield* completeTurnAndAwait(orchestrator, worker, callerTurn);

        // Complete run-1 WITHOUT marking the steered message read -> Orchestrator creates run-2.
        const run2Created = yield* watchEvent(
          orchestrator,
          (event) =>
            event.threadId === targetId &&
            event.type === "run.updated" &&
            event.payload.id !== run1Turn.turn.runId &&
            (event.payload.status === "starting" || event.payload.status === "running"),
        );
        const run2Running = yield* watchEvent(
          orchestrator,
          (event) =>
            event.threadId === targetId &&
            event.type === "provider-turn.updated" &&
            event.payload.status === "running" &&
            event.payload.id !== run1Turn.providerTurnId,
        );
        yield* completeTurnAndAwait(orchestrator, worker, run1Turn);
        yield* Fiber.join(run2Created);
        yield* worker.drain();
        yield* Fiber.join(run2Running);
        yield* worker.drain();

        // Caller must NOT be woken yet while run-2 is still running.
        yield* TestClock.adjust(250);
        yield* worker.drain();
        assert.isFalse(
          harness.turns.some(
            (item) =>
              item.turn.threadId === callerId &&
              item.turn.message.text.includes("The thread you messaged"),
          ),
        );

        // Completing run-2 wakes the caller once.
        const wakeDispatched = yield* watchEvent(
          orchestrator,
          (event) =>
            event.threadId === callerId &&
            event.type === "message.updated" &&
            event.payload.notification !== undefined,
        );
        const run2Turn = harness.turns.filter((item) => item.turn.threadId === targetId)[1]!;
        yield* completeTurnAndAwait(orchestrator, worker, run2Turn);
        yield* Fiber.join(wakeDispatched);
        yield* worker.drain();
        assert.equal(
          harness.turns.filter(
            (item) =>
              item.turn.threadId === callerId &&
              item.turn.message.text.includes("The thread you messaged"),
          ).length,
          1,
        );
      }),
  );
});

realTest(it.effect)(
  "delivers a t3_thread_send completion notice after a server restart on the same SQLite database",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cw-restart-" });
      const dbFile = path.join(dir, "state.sqlite");
      const dbLayer = Sqlite.layerFromPath(dbFile).pipe(
        Layer.provide(
          Layer.succeed(Sqlite.SqliteClientLayer, (config) =>
            NodeSqliteClient.layer({ ...config, readerWorker: false, writerWorker: false }),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      const profile = HARNESS_PROFILES.antigravity;
      const callerId = ThreadId.make("caller-restart");
      const targetId = ThreadId.make("target-restart");

      // Server boot #1: register watch, finish target, and shut down before CompletionWatch runs.
      const boot1Harness = makeHarnessAdapter(profile);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const server = yield* McpServer.McpServer;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* seedThreads([
            threadShellFor(callerId, profile),
            threadShellFor(targetId, profile),
          ]);
          const callerTurn = yield* startTurnOn(
            orchestrator,
            threads,
            worker,
            boot1Harness.turns,
            callerId,
            "restart-caller",
          );
          const targetTurn = yield* sendWatchedToTarget({
            orchestrator,
            server,
            worker,
            turns: boot1Harness.turns,
            callerId,
            targetId,
            profile,
            callerSessionId: callerTurn.turn.providerThread.providerSessionId,
            message: "Work across restart",
          });
          yield* completeTurnAndAwait(orchestrator, worker, callerTurn);
          yield* completeTurnAndAwait(orchestrator, worker, targetTurn);
        }).pipe(
          Effect.provide(makeLayer({ adapters: [boot1Harness.adapter], databaseLayer: dbLayer })),
        ),
      );

      // Server boot #2 on the SAME SQLite file: CompletionWatch.start() replays and wakes caller.
      const boot2Harness = makeHarnessAdapter(profile);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const watches = yield* CompletionWatch;
          const wakeDispatched = yield* watchEvent(
            orchestrator,
            (event) =>
              event.threadId === callerId &&
              event.type === "message.updated" &&
              event.payload.notification !== undefined,
          );
          yield* watches.start();
          yield* Fiber.join(wakeDispatched);
          yield* worker.drain();
          const wakeTurn = boot2Harness.turns.find((item) => item.turn.threadId === callerId);
          assert.isDefined(wakeTurn);
          assert.include(wakeTurn!.turn.message.text, "The thread you messaged");
          assert.include(wakeTurn!.turn.message.text, "ended: completed");
        }).pipe(
          Effect.provide(makeLayer({ adapters: [boot2Harness.adapter], databaseLayer: dbLayer })),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "waits for an unread steer follow-up run across a linked environment before waking the caller on t3_thread_send",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const profile = HARNESS_PROFILES.codex;
        const remoteEnvironmentId = EnvironmentId.make("env-completion-watch-remote");
        const callerId = ThreadId.make("caller-remote-unread-steer");
        const targetId = ThreadId.make("target-remote-unread-steer");

        const remoteHarness = makeHarnessAdapter(profile);
        const remoteCtx = yield* Layer.build(
          makeLayer({
            adapters: [remoteHarness.adapter],
            environmentId: remoteEnvironmentId,
            label: "Remote",
          }),
        );
        const remoteOrchestrator = Context.get(remoteCtx, Orchestrator.OrchestratorV2);
        const remoteServer = Context.get(remoteCtx, McpServer.McpServer);
        const remoteThreads = Context.get(remoteCtx, ThreadManagement.ThreadManagementService);
        const remoteWorker = Context.get(remoteCtx, EffectWorker.OrchestrationEffectWorkerV2);
        const linkSessionId = "link-session:remote";
        yield* seedThreads([
          {
            ...threadShellFor(targetId, profile),
            linkOrigin: { sessionId: linkSessionId, label: "Local", access: "full-access" },
          },
        ]).pipe(Effect.provide(remoteCtx));

        const linkedScopeForRemote: McpInvocationContext.McpInvocationScope = {
          environmentId: remoteEnvironmentId,
          requestNamespace: `linked:${environmentId}`,
          thread: undefined,
          client: {
            sessionId: linkSessionId,
            label: "Local",
            access: "full-access",
            linked: true,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        };

        const baseTestContext = yield* Effect.context<never>();
        const remoteRequestContext = baseTestContext.pipe(
          Context.add(McpInvocationContext.McpInvocationContext, linkedScopeForRemote),
          Context.add(McpSchema.McpServerClient, mcpClient),
        );
        const callRemoteTool = <A>(
          name: string,
          args: Record<string, unknown>,
        ): Effect.Effect<A, OrchestratorMcpFailure> =>
          remoteServer.callTool({ name, arguments: args }).pipe(
            Effect.updateContext((_: Context.Context<never>) => remoteRequestContext),
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: String(cause),
                }),
            ),
            Effect.flatMap((result) =>
              result.isError
                ? Effect.fail(
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: JSON.stringify(result.content),
                    }),
                  )
                : Effect.succeed(result.structuredContent as A),
            ),
          );

        const localHarness = makeHarnessAdapter(profile);
        const localCtx = yield* Layer.build(
          makeLayer({
            adapters: [localHarness.adapter],
            wrapPeerForwarding: (baseForwarding) => ({
              ...baseForwarding,
              call: (_scope, tool, envId, params) => {
                assert.equal(envId, remoteEnvironmentId);
                const {
                  environmentId: _e,
                  notifyOnCompletion: _n,
                  ...rest
                } = params as Record<string, unknown>;
                return callRemoteTool<OrchestratorMcpThreadSendResult>(tool.name, rest) as never;
              },
              waitForThread: (_scope, envId, input) => {
                assert.equal(envId, remoteEnvironmentId);
                const { environmentId: _e, ...rest } = input;
                return callRemoteTool<OrchestratorMcpThreadWaitResult>("t3_thread_wait", rest);
              },
            }),
          }),
        );
        const localOrchestrator = Context.get(localCtx, Orchestrator.OrchestratorV2);
        const localServer = Context.get(localCtx, McpServer.McpServer);
        const localThreads = Context.get(localCtx, ThreadManagement.ThreadManagementService);
        const localWorker = Context.get(localCtx, EffectWorker.OrchestrationEffectWorkerV2);
        const localWatches = Context.get(localCtx, CompletionWatch);
        yield* seedThreads([threadShellFor(callerId, profile)]).pipe(Effect.provide(localCtx));
        yield* localWatches.start().pipe(Effect.provide(localCtx));

        const callerTurn = yield* startTurnOn(
          localOrchestrator,
          localThreads,
          localWorker,
          localHarness.turns,
          callerId,
          "remote-steer-caller",
        );
        const targetRun1 = yield* startTurnOn(
          remoteOrchestrator,
          remoteThreads,
          remoteWorker,
          remoteHarness.turns,
          targetId,
          "remote-steer-target-run1",
        );

        const sent = yield* localServer
          .callTool({
            name: "t3_thread_send",
            arguments: {
              environmentId: remoteEnvironmentId,
              threadId: targetId,
              message: "Follow up on linked peer after current turn",
              notifyOnCompletion: true,
            },
          })
          .pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              callerScopeFor(callerId, profile, callerTurn.turn.providerThread.providerSessionId),
            ),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          );
        assert.isFalse(sent.isError, JSON.stringify(sent.content));
        yield* remoteWorker.drain();
        yield* localWorker.drain();

        // Caller finishes its own turn and goes idle before remote target finishes.
        yield* completeTurnAndAwait(localOrchestrator, localWorker, callerTurn);

        // Remote target run-1 finishes WITHOUT reading the steer -> unread-steer recovery creates run-2.
        const run2Created = yield* watchEvent(
          remoteOrchestrator,
          (event) =>
            event.threadId === targetId &&
            event.type === "run.updated" &&
            event.payload.id !== targetRun1.turn.runId &&
            (event.payload.status === "starting" || event.payload.status === "running"),
        );
        const run2Running = yield* watchEvent(
          remoteOrchestrator,
          (event) =>
            event.threadId === targetId &&
            event.type === "provider-turn.updated" &&
            event.payload.status === "running" &&
            event.payload.id !== targetRun1.providerTurnId,
        );
        yield* completeTurnAndAwait(remoteOrchestrator, remoteWorker, targetRun1);
        yield* Fiber.join(run2Created);
        yield* remoteWorker.drain();
        yield* Fiber.join(run2Running);
        yield* remoteWorker.drain();

        // Caller on local env must NOT be woken while remote run-2 is still active.
        yield* TestClock.adjust(1_250);
        yield* remoteWorker.drain();
        yield* localWorker.drain();
        assert.isFalse(
          localHarness.turns.some(
            (item) =>
              item.turn.threadId === callerId &&
              item.turn.message.text.includes("The thread you messaged"),
          ),
        );

        // Completing remote run-2 wakes the local caller exactly once with the remote environmentId.
        const wakeDispatched = yield* watchEvent(
          localOrchestrator,
          (event) =>
            event.threadId === callerId &&
            event.type === "message.updated" &&
            event.payload.notification !== undefined,
        );
        const targetRun2 = remoteHarness.turns.filter(
          (item) => item.turn.threadId === targetId,
        )[1]!;
        yield* completeTurnAndAwait(remoteOrchestrator, remoteWorker, targetRun2);
        yield* Fiber.join(wakeDispatched);
        yield* localWorker.drain();
        const wakeTurns = localHarness.turns.filter(
          (item) =>
            item.turn.threadId === callerId &&
            item.turn.message.text.includes("The thread you messaged"),
        );
        assert.equal(wakeTurns.length, 1);
        assert.include(wakeTurns[0]!.turn.message.text, "ended: completed");
        assert.include(
          wakeTurns[0]!.turn.message.text,
          `t3_thread_read threadId ${targetId} environmentId ${remoteEnvironmentId}`,
        );
      }),
    ),
);
