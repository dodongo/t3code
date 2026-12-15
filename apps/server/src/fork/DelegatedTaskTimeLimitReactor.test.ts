import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DelegationProfileName,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import type { DelegationSettings } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpInvocationContext } from "../mcp/McpInvocationContext.ts";
import { HandlersLayer } from "../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import { handlers, toolkit } from "./mcp/taskTime.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ForkReadModel } from "./ReadModel.ts";
import { DelegatedTaskDeadlines } from "./DelegatedTaskDeadlines.ts";
import { start, timeLimitNotice } from "./DelegatedTaskTimeLimitReactor.ts";

const parentId = ThreadId.make("parent");
const childId = ThreadId.make("child");
const taskId = NodeId.make("task");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerSessionId = ProviderSessionId.make("session");
const providerThreadId = ProviderThreadId.make("provider-thread");
const rootNodeId = NodeId.make("child-root");
const attemptId = RunAttemptId.make("attempt");
const timestamp = DateTime.makeUnsafe(0);
const modelSelection = { instanceId, model: "test-model" };
const run: OrchestrationV2Run = {
  id: RunId.make("child-run"),
  threadId: childId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make("first-message"),
  rootNodeId,
  activeAttemptId: attemptId,
  delegatedTaskId: taskId,
  status: "running",
  requestedAt: timestamp,
  startedAt: timestamp,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
};
const task: OrchestrationV2Subagent = {
  id: taskId,
  threadId: parentId,
  runId: RunId.make("parent-run"),
  parentNodeId: NodeId.make("parent-root"),
  childThreadId: childId,
  origin: "app_owned",
  createdBy: "agent",
  driver,
  providerInstanceId: instanceId,
  providerThreadId: null,
  nativeTaskRef: null,
  prompt: "Work",
  title: null,
  model: null,
  status: "running",
  result: null,
  startedAt: timestamp,
  completedAt: null,
  updatedAt: timestamp,
};
const turn: OrchestrationV2ProviderTurn = {
  id: ProviderTurnId.make("turn"),
  providerThreadId,
  nodeId: rootNodeId,
  runAttemptId: attemptId,
  nativeTurnRef: null,
  ordinal: 1,
  status: "running",
  startedAt: timestamp,
  completedAt: null,
};
const thread: OrchestrationV2AppThread = {
  id: childId,
  projectId: ProjectId.make("project"),
  title: "Delegated task",
  createdBy: "agent",
  creationSource: "server",
  providerInstanceId: instanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: providerThreadId,
  lineage: { parentThreadId: parentId, rootThreadId: parentId, relationshipToParent: "subagent" },
  forkedFrom: null,
  createdAt: timestamp,
  updatedAt: timestamp,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
};

it("timeLimitNotice: renders configured text and the default notice", () => {
  const defaultDelegation: DelegationSettings = { providerByVendor: {}, profiles: {} };
  assert.equal(
    timeLimitNotice(17, defaultDelegation),
    "Time limit: you have 17 minutes for this task. Plan to return your result before it runs out.",
  );
  assert.equal(
    timeLimitNotice(9, {
      ...defaultDelegation,
      timeLimit: { firstMessageText: "Work for {minutes} minutes. Stop after {minutes}." },
    }),
    "Work for 9 minutes. Stop after 9.",
  );
});

type Scenario =
  | "running"
  | "completed"
  | "waiting"
  | "waiting-run"
  | "no-turn"
  | "restart"
  | "unprofiled"
  | "no-limit"
  | "native"
  | "starting"
  | "queued"
  | "second-run"
  | "parent-send"
  | "other-send"
  | "deadline-change"
  | "deadline-from-unlimited"
  | "deadline-on-restart";

it.effect.each([
  "running",
  "completed",
  "waiting",
  "waiting-run",
  "no-turn",
  "restart",
  "unprofiled",
  "no-limit",
  "native",
  "starting",
  "queued",
  "second-run",
  "parent-send",
  "other-send",
  "deadline-change",
  "deadline-from-unlimited",
  "deadline-on-restart",
] satisfies Scenario[])("start: %s", (scenario) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    let eventNumber = 0;
    const base = (threadId: ThreadId) => ({
      threadId,
      id: EventId.make(`event:${++eventNumber}`),
      occurredAt: timestamp,
    });
    const publish = (event: OrchestrationV2DomainEvent) =>
      projections.apply(event).pipe(Effect.andThen(Queue.offer(events, event)));
    yield* projections.apply({
      type: "thread.created",
      ...base(parentId),
      payload: {
        ...thread,
        id: parentId,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, rootThreadId: parentId, relationshipToParent: null },
      },
    });
    yield* projections.apply({
      type: "thread.created",
      ...base(childId),
      payload: {
        ...thread,
        ...(scenario === "unprofiled"
          ? {}
          : { delegationProfile: DelegationProfileName.make("worker") }),
      },
    });
    yield* projections.apply({
      type: "provider-thread.updated",
      ...base(childId),
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId,
        appThreadId: childId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    });
    yield* projections.apply({
      type: "run.created",
      ...base(childId),
      payload: {
        ...run,
        status:
          scenario === "waiting" || scenario === "waiting-run"
            ? "waiting"
            : scenario === "starting" || scenario === "queued"
              ? scenario
              : "running",
      },
    });
    yield* projections.apply({
      type: "subagent.updated",
      ...base(parentId),
      nodeId: taskId,
      payload: {
        ...task,
        status: scenario === "waiting" ? "waiting" : "running",
        origin: scenario === "native" ? "provider_native" : "app_owned",
      },
    });
    if (scenario !== "no-turn") {
      yield* projections.apply({ type: "provider-turn.updated", ...base(childId), payload: turn });
    }
    const attempts: OrchestrationV2ServerCommand[] = [];
    const delivered = new Set<string>();
    const deps = Layer.mock(OrchestratorV2)({
      streamDomainEvents: Stream.fromQueue(events),
      dispatch: (command) =>
        Effect.sync(() => {
          attempts.push(command);
          delivered.add(command.commandId);
          return { sequence: 1, storedEvents: [] };
        }),
    });
    const startReactor = start().pipe(Effect.provide(deps));
    if (scenario === "restart") {
      yield* TestClock.adjust("61 seconds");
      for (let count = 0; count < 2; count++) {
        yield* Effect.scoped(startReactor.pipe(Effect.andThen(TestClock.adjust("1 second"))));
      }
      assert.lengthOf(attempts, 2);
      assert.lengthOf(delivered, 1);
      assert.isTrue(attempts.every((command) => command.commandId.endsWith(":task:100:child-run")));
      return;
    }
    const deadlines = yield* DelegatedTaskDeadlines;
    if (scenario === "deadline-on-restart") {
      yield* deadlines.set(taskId, childId, 90_000);
      yield* TestClock.adjust("61 seconds");
      yield* startReactor;
      yield* TestClock.adjust("28 seconds");
      assert.isEmpty(attempts);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(
        attempts.map(({ type }) => type),
        ["run.interrupt"],
      );
      return;
    }
    yield* startReactor;
    if (scenario === "deadline-change" || scenario === "deadline-from-unlimited") {
      yield* TestClock.adjust("50 seconds");
      yield* deadlines.set(taskId, childId, 90_000);
      yield* TestClock.adjust("20 seconds");
      assert.isEmpty(attempts);
      yield* deadlines.set(taskId, childId, 75_000);
      const at = yield* DateTime.now;
      yield* publish({
        type: "message.updated",
        ...base(childId),
        occurredAt: at,
        payload: {
          id: MessageId.make("message:mcp:session:thread-send:after-override"),
          threadId: childId,
          runId: run.id,
          nodeId: rootNodeId,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: parentId,
          text: "Return your current findings.",
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      });
      yield* TestClock.adjust("4 seconds");
      assert.isEmpty(attempts);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(
        attempts.map(({ type }) => type),
        ["run.interrupt"],
      );
      return;
    }
    if (scenario === "parent-send" || scenario === "other-send") {
      yield* TestClock.adjust("55 seconds");
      assert.isEmpty(attempts);
      const at = yield* DateTime.now;
      yield* publish({
        type: "message.updated",
        ...base(childId),
        occurredAt: at,
        payload: {
          id: MessageId.make("message:mcp:session:thread-send:update"),
          threadId: childId,
          runId: run.id,
          nodeId: rootNodeId,
          role: "user",
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: scenario === "parent-send" ? parentId : ThreadId.make("sibling"),
          text: "Update the work.",
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      });
      yield* TestClock.adjust("4 seconds");
      const [read] = yield* Effect.gen(function* () {
        const tools = yield* toolkit;
        return yield* tools.handle("t3_task_time", {}).pipe(Effect.flatMap(Stream.runCollect));
      }).pipe(
        Effect.provide(Layer.merge(HandlersLayer.layer(handlers), liveThreadsLayer)),
        Effect.provideService(McpInvocationContext, {
          environmentId: EnvironmentId.make("environment"),
          requestNamespace: "session",
          thread: { threadId: childId, providerSessionId, providerInstanceId: instanceId },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        }),
      );
      assert.deepEqual(read?.result, {
        task: { elapsedSeconds: scenario === "parent-send" ? 4 : 59, limitSeconds: 60 },
      });
      yield* TestClock.adjust("1 second");
      if (scenario === "parent-send") {
        assert.isEmpty(attempts);
        yield* TestClock.adjust("54 seconds");
        assert.isEmpty(attempts);
        yield* TestClock.adjust("1 second");
      }
      assert.deepEqual(
        attempts.map(({ type }) => type),
        ["run.interrupt"],
      );
      return;
    }
    yield* TestClock.adjust("44 seconds");
    assert.isEmpty(attempts);
    if (scenario === "completed") {
      yield* publish({
        type: "subagent.updated",
        ...base(parentId),
        nodeId: taskId,
        payload: { ...task, status: "completed" },
      });
    }
    yield* TestClock.adjust("15 seconds");
    assert.isEmpty(attempts);
    yield* TestClock.adjust("1 second");
    const stops =
      scenario === "running" ||
      scenario === "second-run" ||
      scenario === "no-turn" ||
      scenario === "starting";
    assert.lengthOf(attempts, stops ? 1 : 0);
    if (scenario === "waiting" || scenario === "waiting-run" || scenario === "queued") {
      if (scenario === "waiting")
        yield* projections.apply({
          type: "subagent.updated",
          ...base(parentId),
          nodeId: taskId,
          payload: task,
        });
      yield* publish({ type: "run.updated", ...base(childId), payload: run });
      yield* TestClock.adjust("1 second");
      yield* publish({ type: "run.updated", ...base(childId), payload: run });
      yield* TestClock.adjust("1 second");
      assert.lengthOf(attempts, 1);
      assert.isTrue(attempts[0]?.commandId.endsWith(":task:100:child-run"));
    }
    for (const command of attempts) {
      assert.deepEqual(command, {
        type: "run.interrupt",
        commandId: CommandId.make(`server:delegated-task-time-limit:${taskId}:100:child-run`),
        threadId: childId,
        runId: run.id,
        reason: "time limit",
      });
    }
    if (scenario === "second-run") {
      const secondRun = { ...run, id: RunId.make("second-run"), ordinal: 2 };
      yield* publish({
        type: "run.updated",
        ...base(childId),
        payload: { ...run, status: "interrupted" },
      });
      yield* publish({ type: "run.created", ...base(childId), payload: secondRun });
      yield* TestClock.adjust("1 second");
      yield* publish({ type: "run.updated", ...base(childId), payload: secondRun });
      yield* TestClock.adjust("1 second");
      assert.lengthOf(attempts, 2);
      const second = attempts[1];
      assert.equal(second?.type, "run.interrupt");
      if (second?.type === "run.interrupt") {
        assert.equal(second.commandId, `server:delegated-task-time-limit:${taskId}:100:second-run`);
        assert.equal(second.runId, secondRun.id);
      }
    }
    if (scenario === "running") {
      const followUpTaskId = NodeId.make("follow-up-task");
      const followUpRunId = RunId.make("follow-up-run");
      const startedAt = yield* DateTime.now;
      yield* publish({
        type: "subagent.updated",
        ...base(parentId),
        nodeId: taskId,
        payload: { ...task, status: "completed", completedAt: startedAt },
      });
      yield* publish({
        type: "run.updated",
        ...base(childId),
        payload: { ...run, status: "completed", completedAt: startedAt },
      });
      yield* publish({
        type: "subagent.updated",
        ...base(parentId),
        nodeId: followUpTaskId,
        payload: { ...task, id: followUpTaskId, startedAt },
      });
      yield* publish({
        type: "run.created",
        ...base(childId),
        payload: {
          ...run,
          id: followUpRunId,
          ordinal: 2,
          delegatedTaskId: followUpTaskId,
          requestedAt: startedAt,
          startedAt,
        },
      });
      yield* TestClock.adjust("59 seconds");
      assert.lengthOf(attempts, 1);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(attempts, 2);
      const followUp = attempts[1];
      assert.equal(followUp?.type, "run.interrupt");
      assert.equal(
        followUp?.commandId,
        "server:delegated-task-time-limit:follow-up-task:100:follow-up-run",
      );
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(Sqlite.layerMemory),
        ),
        ForkReadModel.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(Sqlite.layerMemory),
        ),
        DelegatedTaskDeadlines.layer.pipe(Layer.provide(Sqlite.layerMemory)),
        ServerSettings.layerTest({
          delegation: {
            profiles: {
              worker: {
                model: "openai:worker",
                checkout: "shared",
                deniedSkills: [],
                ...(scenario === "no-limit" || scenario === "deadline-from-unlimited"
                  ? {}
                  : { timeLimitMinutes: 1 }),
              },
            },
          },
        }),
      ),
    ),
  ),
);
