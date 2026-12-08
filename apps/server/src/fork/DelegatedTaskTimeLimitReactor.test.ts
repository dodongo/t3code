import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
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
import type { DelegationSettings, ServerSettings as ServerSettingsValue } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  OrchestratorCommandRejectedError,
  OrchestratorV2,
} from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DelegatedTaskTime from "./delegatedTaskTime.ts";
import {
  isTimeLimitMessage,
  start,
  addedTimeNotice,
  timeLimitNotice,
} from "./DelegatedTaskTimeLimitReactor.ts";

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

it("timeLimitNotice: renders configured text and the default reminder schedule", () => {
  const defaultDelegation: DelegationSettings = { providerByVendor: {}, profiles: {} };
  assert.equal(
    timeLimitNotice(17, defaultDelegation),
    "Time limit: you have 17 minutes for this task, with reminders at 75% and 90%. Plan to return your result before it runs out.",
  );
  assert.equal(
    timeLimitNotice(9, {
      ...defaultDelegation,
      timeLimit: { firstMessageText: "Work for {minutes} minutes. Stop after {minutes}." },
    }),
    "Work for 9 minutes. Stop after 9.",
  );
  assert.equal(
    timeLimitNotice(17, {
      ...defaultDelegation,
      timeLimit: { reminders: [{ percent: 60, text: "Wrap up." }] },
    }),
    "Time limit: you have 17 minutes for this task, with a reminder at 60%. Plan to return your result before it runs out.",
  );
  assert.equal(
    timeLimitNotice(17, { ...defaultDelegation, timeLimit: { reminders: [] } }),
    "Time limit: you have 17 minutes for this task. Plan to return your result before it runs out.",
  );
});

type Scenario =
  | "live reminders"
  | "no reminders"
  | "running"
  | "completed"
  | "waiting"
  | "waiting-run"
  | "no-turn"
  | "unsupported"
  | "restart"
  | "unprofiled"
  | "no-limit"
  | "native"
  | "queue-race"
  | "starting"
  | "queued"
  | "second-run"
  | "added-time"
  | "added-after-final"
  | "short extension";

it.effect.each([
  "live reminders",
  "no reminders",
  "running",
  "completed",
  "waiting",
  "waiting-run",
  "no-turn",
  "unsupported",
  "restart",
  "unprofiled",
  "no-limit",
  "native",
  "queue-race",
  "starting",
  "queued",
  "second-run",
  "added-time",
  "added-after-final",
  "short extension",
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
    const settings = yield* ServerSettings.ServerSettingsService;
    const settingsChanges = yield* Queue.unbounded<ServerSettingsValue>();
    const { delegation } = yield* settings.getSettings;
    if (scenario === "no reminders") {
      yield* settings.updateSettings({
        delegation: { ...delegation, timeLimit: { reminders: [] } },
      });
    }
    if (scenario === "short extension") {
      yield* settings.updateSettings({
        delegation: {
          ...delegation,
          profiles: { worker: { ...delegation.profiles.worker!, timeLimitMinutes: 15 } },
        },
      });
    }
    const deps = Layer.mergeAll(
      Layer.mock(OrchestratorV2)({
        streamDomainEvents: Stream.fromQueue(events),
        dispatch: (command) =>
          Effect.gen(function* () {
            attempts.push(command);
            if (
              command.type === "message.dispatch" &&
              scenario === "queue-race" &&
              attempts.length === 1 &&
              isTimeLimitMessage(command.messageId)
            ) {
              return yield* new OrchestratorCommandRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                retryableRefusal: "This message requires an active turn.",
              });
            }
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
                turns: {
                  ...CodexProviderCapabilitiesV2.turns,
                  supportsActiveSteering: scenario !== "unsupported",
                },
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
      Layer.succeed(ServerSettings.ServerSettingsService, {
        ...settings,
        subscribeChanges: Effect.succeed(Stream.fromQueue(settingsChanges)),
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
    if (scenario === "added-time") {
      yield* (yield* DelegatedTaskTime.DelegatedTaskTime).addMinutes(taskId, 1, Infinity);
    }
    yield* startReactor;
    if (scenario === "added-time") {
      yield* TestClock.adjust("89 seconds");
      assert.isEmpty(attempts);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(
        attempts.map(({ commandId }) => commandId),
        ["server:delegated-task-time-limit:task:2:75"],
      );
      yield* TestClock.adjust("30 seconds");
      assert.equal(attempts.at(-1)?.type, "run.interrupt");
      assert.lengthOf(attempts, 3);
      return;
    }
    if (scenario === "short extension") {
      yield* TestClock.adjust("816 seconds");
      assert.lengthOf(attempts, 2);
      yield* (yield* DelegatedTaskTime.DelegatedTaskTime).addMinutes(taskId, 1, 900_000);
      yield* TestClock.adjust("47 seconds");
      assert.lengthOf(attempts, 2);
      yield* TestClock.adjust("1 second");
      assert.equal(attempts[2]?.commandId, "server:delegated-task-time-limit:task:16:90");
      return;
    }
    if (scenario === "added-after-final") {
      yield* TestClock.adjust("55 seconds");
      assert.lengthOf(attempts, 2);
      yield* (yield* DelegatedTaskTime.DelegatedTaskTime).addMinutes(taskId, 1, 60_000);
      yield* TestClock.adjust("34 seconds");
      assert.lengthOf(attempts, 2);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("18 seconds");
      yield* TestClock.adjust("12 seconds");
      assert.deepEqual(
        attempts.map(({ commandId }) => commandId),
        [
          "server:delegated-task-time-limit:task:75",
          "server:delegated-task-time-limit:task:90",
          "server:delegated-task-time-limit:task:2:75",
          "server:delegated-task-time-limit:task:2:90",
          "server:delegated-task-time-limit:task:100:child-run",
        ],
      );
      return;
    }
    if (scenario === "no reminders") {
      yield* TestClock.adjust("59 seconds");
      assert.isEmpty(attempts);
      yield* TestClock.adjust("1 second");
      assert.deepEqual(
        attempts.map(({ type }) => type),
        ["run.interrupt"],
      );
      return;
    }
    if (scenario === "live reminders") {
      yield* TestClock.adjust("46 seconds");
      assert.lengthOf(attempts, 1);
      assert.equal(attempts[0]?.commandId, "server:delegated-task-time-limit:task:75");
      const update = (
        reminders: NonNullable<NonNullable<DelegationSettings["timeLimit"]>["reminders"]>,
      ) =>
        settings
          .updateSettings({ delegation: { ...delegation, timeLimit: { reminders } } })
          .pipe(Effect.flatMap((updated) => Queue.offer(settingsChanges, updated)));
      yield* update([
        { percent: 70, text: "Past stage." },
        { percent: 75, text: "Already sent." },
        { percent: 80, text: "Wrap up sooner." },
        { percent: 90, text: "Old final text." },
      ]);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(attempts, 1);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(attempts, 2);
      const sooner = attempts[1];
      assert.equal(sooner?.commandId, "server:delegated-task-time-limit:task:80");
      assert.equal(
        sooner?.type === "message.dispatch" ? sooner.text : undefined,
        "Wrap up sooner.",
      );
      yield* update([{ percent: 90, text: "New final text." }]);
      yield* TestClock.adjust("5 seconds");
      assert.lengthOf(attempts, 2);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(attempts, 3);
      const final = attempts[2];
      assert.equal(final?.commandId, "server:delegated-task-time-limit:task:90");
      assert.equal(final?.type === "message.dispatch" ? final.text : undefined, "New final text.");
      yield* TestClock.adjust("6 seconds");
      assert.lengthOf(attempts, 4);
      assert.equal(attempts[3]?.type, "run.interrupt");
      return;
    }
    yield* TestClock.adjust("44 seconds");
    assert.lengthOf(attempts, 0);
    if (scenario === "completed") {
      yield* publish({
        type: "subagent.updated",
        ...base(parentId),
        nodeId: taskId,
        payload: { ...task, status: "completed" },
      });
    }
    yield* TestClock.adjust("1 second");
    const sends = scenario === "running" || scenario === "queue-race" || scenario === "second-run";
    const stops =
      sends || scenario === "unsupported" || scenario === "no-turn" || scenario === "starting";
    assert.lengthOf(attempts, sends ? 1 : 0);
    yield* TestClock.adjust("8 seconds");
    assert.lengthOf(attempts, sends ? 1 : 0);
    yield* TestClock.adjust("1 second");
    assert.lengthOf(attempts, sends ? 2 : 0);
    yield* TestClock.adjust("6 seconds");
    assert.lengthOf(attempts, (sends ? 2 : 0) + (stops ? 1 : 0));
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
    if (sends) {
      assert.isTrue(attempts[0]?.commandId.endsWith(":task:75"));
      assert.isTrue(attempts[1]?.commandId.endsWith(":task:90"));
      assert.isTrue(attempts[2]?.commandId.endsWith(":task:100:child-run"));
      assert.lengthOf(delivered, scenario === "queue-race" ? 2 : 3);
    }
    for (const command of attempts) {
      if (command.type === "message.dispatch") {
        assert.equal(command.threadId, childId);
        const stage = command.commandId.endsWith(":90") ? 90 : 75;
        assert.isTrue(command.commandId.endsWith(`:${stage}`));
        assert.equal(
          command.text,
          stage === 90
            ? "You have used 90% of your time limit. Return your best result now, and list the work still left so it can be scheduled."
            : "You have used 75% of your time limit. Wrap up and return your result before time runs out.",
        );
        assert.deepEqual(command.dispatchMode, {
          type: "steer_active",
          targetRunId: run.id,
        });
      } else {
        assert.deepEqual(command, {
          type: "run.interrupt",
          commandId: command.commandId,
          threadId: childId,
          runId: run.id,
          reason: "time limit",
        });
      }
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
      assert.lengthOf(attempts, 4);
      const second = attempts[3];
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
      yield* TestClock.adjust("44 seconds");
      assert.lengthOf(attempts, 3);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(attempts, 4);
      const followUp = attempts[3];
      assert.equal(followUp?.type, "message.dispatch");
      if (followUp?.type === "message.dispatch") {
        assert.isTrue(followUp.messageId.endsWith(":follow-up-task:75"));
        assert.deepEqual(followUp.dispatchMode, {
          type: "steer_active",
          targetRunId: followUpRunId,
        });
      }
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
