import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DelegationProfileName,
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
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DelegatedTaskTime from "./delegatedTaskTime.ts";
import { start, addedTimeNotice, timeLimitNotice } from "./DelegatedTaskTimeLimitReactor.ts";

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

it("addedTimeNotice: renders the default and configured added-time text", () => {
  const defaultDelegation: DelegationSettings = { providerByVendor: {}, profiles: {} };
  assert.equal(
    addedTimeNotice(16, 1, defaultDelegation),
    "Your time limit for this task is now 16 minutes, 1 more than before.",
  );
  assert.equal(
    addedTimeNotice(25, 10, {
      ...defaultDelegation,
      timeLimit: { addedTimeText: "{addedMinutes} added, {minutes} in total, {minutes} max." },
    }),
    "10 added, 25 in total, 25 max.",
  );
});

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
  | "added-time";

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
  "added-time",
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
    const unused = () => Effect.die("Unexpected provider operation");
    const deps = Layer.mergeAll(
      Layer.mock(OrchestratorV2)({
        streamDomainEvents: Stream.fromQueue(events),
        dispatch: (command) =>
          Effect.sync(() => {
            attempts.push(command);
            delivered.add(command.commandId);
            return { sequence: 1, storedEvents: [] };
          }),
      }),
      Layer.mock(ProviderSessionManagerV2)({
        get: () =>
          Effect.succeedSome({
            instanceId,
            driver,
            providerSessionId,
            events: Stream.empty,
            providerSession: {
              id: providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "running",
              cwd: "/project",
              model: null,
              capabilities: {
                ...CodexProviderCapabilitiesV2,
                turns: { ...CodexProviderCapabilitiesV2.turns, supportsActiveSteering: true },
              },
              createdAt: timestamp,
              updatedAt: timestamp,
              lastError: null,
              extensionStatuses: [],
            },
            ensureThread: unused,
            resumeThread: unused,
            startTurn: unused,
            steerTurn: unused,
            interruptTurn: unused,
            respondToRuntimeRequest: unused,
            readThreadSnapshot: unused,
            rollbackThread: unused,
            forkThread: unused,
          }),
      }),
    );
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
    yield* startReactor;
    if (scenario === "added-time") {
      yield* TestClock.adjust("55 seconds");
      assert.isEmpty(attempts);
      yield* (yield* DelegatedTaskTime.DelegatedTaskTime).addMinutes(taskId, 1, 60_000);
      yield* TestClock.adjust("64 seconds");
      assert.isEmpty(attempts);
      yield* TestClock.adjust("1 second");
      yield* publish({ type: "run.updated", ...base(childId), payload: run });
      yield* TestClock.adjust("1 second");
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
        commandId: CommandId.make("server:delegated-task-time-limit:task:100:child-run"),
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
        assert.equal(second.commandId, "server:delegated-task-time-limit:task:100:second-run");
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
        DelegatedTaskTime.layerMemory,
        ServerSettings.layerTest({
          delegation: {
            profiles: {
              worker: {
                model: "openai:worker",
                checkout: "shared",
                deniedSkills: [],
                ...(scenario === "no-limit" ? {} : { timeLimitMinutes: 1 }),
              },
            },
          },
        }),
      ),
    ),
  ),
);
