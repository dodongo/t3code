import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { ForkHooks } from "../fork/ForkHooks.ts";
import { makeCodemodeTasks } from "../fork/mcp/codemodeTasks.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { layerNoRepositoryGit } from "../../testkit/NoRepositoryGit.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };

type StartedTurn = {
  readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
};

const makeAdapter = (
  cwd: string,
  turns: Array<StartedTurn>,
  interrupt: () => Effect.Effect<void>,
) => {
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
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
            cwd,
            model: modelSelection.model,
            capabilities: ClaudeProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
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
            Effect.gen(function* () {
              turns.push({ turn, events });
              yield* Queue.offer(events, {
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
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.suspend(interrupt),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

const makeLayer = (
  cwd: string,
  adapter: ProviderAdapter.ProviderAdapter["Service"],
  sweeps: Map<string, Effect.Effect<void>>,
) => {
  const layerSupport = McpToolkitSupport.makeMcpTestBaseLayer({
    name: "task-cancel-usage-limit",
    databaseLayer: Sqlite.layerMemory,
    workspace: cwd,
    vcsProcessLayer: layerNoRepositoryGit,
    adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    providerRegistry: ProviderRegistryMock.layer(),
  });
  const layerRecovery = UsageLimitRecoveryWorker.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Scheduler.Scheduler, {
          register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
            Effect.gen(function* () {
              const context = yield* Effect.context<R>();
              sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
            }),
        }),
        ProjectionStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
        ServerSettings.layerTest({ autoResumeLimitedThreads: true }),
      ),
    ),
  );
  return Layer.merge(OrchestratorMcpService.layer, layerRecovery).pipe(
    Layer.provideMerge(layerSupport),
  );
};

const taskEventWaiter = (orchestrator: Orchestrator.OrchestratorV2["Service"]) => {
  let afterSequence = 0;
  const waitFor = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    orchestrator.streamStoredEvents.pipe(
      Stream.filter(({ sequence, event }) => sequence > afterSequence && predicate(event)),
      Stream.take(1),
      Stream.runForEach(({ sequence }) =>
        Effect.sync(() => {
          afterSequence = sequence;
        }),
      ),
    );
  return {
    waitFor,
    turnRunning: () =>
      waitFor(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
  };
};

// A delegated child that fails on a usage limit is armed to continue at the reset.
// Once its parent cancels the task, nothing is waiting for that continuation.
it.effect.each([
  { cancel: "after its limit", cancelStatus: "failed", resumed: false },
  { cancel: "before the sweep arms recovery", cancelStatus: "failed", resumed: false },
  { cancel: "after its report delivery was disposed", cancelStatus: "failed", resumed: false },
  { cancel: "after unrelated child work fails", cancelStatus: "failed", resumed: true },
  { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
  { cancel: "never", cancelStatus: null, resumed: true },
] as const)(
  "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
  ({ cancel, cancelStatus, resumed }) =>
    Effect.gen(function* () {
      const cwd = yield* ProviderReplayHarness.emptyWorkspace;
      // Set while the provider's usage-limit result is already on its way.
      let limitInFlight: Effect.Effect<void> = Effect.void;
      const turns: Array<StartedTurn> = [];
      const adapter = makeAdapter(cwd, turns, () => limitInFlight);
      const sweeps = new Map<string, Effect.Effect<void>>();
      const layerTest = makeLayer(cwd, adapter, sweeps);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const sweep = Effect.andThen(
          Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
          worker.drain(),
        );
        const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
        const { waitFor, turnRunning } = taskEventWaiter(orchestrator);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel-limit"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });

        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* turnRunning();

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* turnRunning();
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const childThreadId = task.childThreadId!;
        const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
          .providerTurns[0]!;

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel-limit"),
          requestNamespace: "provider-session:task-cancel-limit",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel-limit",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cancelTask = Effect.fnUntraced(function* (clientRequestId = "cancel-task") {
          const result = yield* service.cancelTask(scope, {
            taskId: task.id,
            clientRequestId,
          });
          yield* worker.drain();
          return result.status;
        });

        const now = yield* DateTime.now;
        const hitLimit = (started: StartedTurn, providerTurn: typeof childTurn) =>
          Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...providerTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: providerTurn.providerThreadId,
                providerTurnId: providerTurn.id,
                runOrdinal: started.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(started.events, event),
            { discard: true },
          );
        let cancelled: string | null = null;
        if (cancel === "as its limit lands") {
          limitInFlight = hitLimit(child, childTurn);
          cancelled = yield* cancelTask();
        } else {
          yield* hitLimit(child, childTurn);
        }
        yield* waitFor(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "failed",
        );
        yield* worker.drain();

        if (cancel === "after unrelated child work fails") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-unrelated"),
            threadId: childThreadId,
            messageId: MessageId.make("message:start-unrelated"),
            text: "Check a separate change",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* turnRunning();
          const unrelated = turns.filter((entry) => entry.turn.threadId === childThreadId).at(-1)!;
          const { providerTurns } = yield* orchestrator.getThreadProjection(childThreadId);
          const unrelatedTurn = providerTurns.find(
            (turn) => turn.runAttemptId === unrelated.turn.attemptId,
          )!;
          yield* hitLimit(unrelated, unrelatedTurn);
          yield* waitFor(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === unrelated.turn.runId &&
              event.payload.status === "failed",
          );
          yield* worker.drain();
        }

        if (cancel !== "never" && cancel !== "as its limit lands") {
          if (cancel !== "before the sweep arms recovery") yield* sweep;
          if (cancel === "after its report delivery was disposed") {
            yield* orchestrator.dispatch({
              type: "delegated_task.completion-delivery.dispose",
              commandId: CommandId.make("dispose-report-delivery"),
              parentThreadId,
              taskId: task.id,
            });
          }
          const parentBefore = yield* orchestrator.getThreadProjection(parentThreadId);
          const reported = parentBefore.subagents.find((candidate) => candidate.id === task.id)!;
          assert.equal(reported.status, "failed");
          assert.isNotNull(reported.result);

          cancelled = yield* cancelTask();
          const { thread: stopped } = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(stopped.limitRecovery?.autoResume, resumed);
          assert.equal(yield* cancelTask(), cancelStatus);
          assert.equal(yield* cancelTask("cancel-task-again"), cancelStatus);
          const { thread: retried } = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(retried.limitRecovery, stopped.limitRecovery);
          const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            parentAfter.subagents.find((candidate) => candidate.id === task.id),
            {
              ...reported,
              completionDelivery: { state: "disposed", observedByRunId: null },
            },
          );
        }
        yield* sweep;
        assert.equal(cancelled, cancelStatus);

        yield* TestClock.adjust("1 minute");
        yield* sweep;
        const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
        assert.deepEqual(
          childAfter.messages.flatMap((message) => (message.role === "user" ? [message.text] : [])),
          [
            "Review the change",
            ...(cancel === "after unrelated child work fails" ? ["Check a separate change"] : []),
            ...(resumed ? ["Continue where you left off."] : []),
          ],
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// task_cancel promises to stop the task's queued turns in its child thread. A follow-up the
// parent queued there with t3_thread_send is one of them, and a held leftover blocks
// "Turn into project" as unfinished work.
it.effect("task_cancel cancels the follow-up its parent queued in the child", () =>
  Effect.gen(function* () {
    const cwd = yield* ProviderReplayHarness.emptyWorkspace;
    const turns: Array<StartedTurn> = [];
    // Set once the child runs: the provider confirms Stop by ending its turn.
    let onInterrupt: Effect.Effect<void> = Effect.void;
    const layerTest = makeLayer(
      cwd,
      makeAdapter(cwd, turns, () => onInterrupt),
      new Map(),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const parentThreadId = ThreadId.make("thread:task-cancel-follow-up-parent");
      const { turnRunning } = taskEventWaiter(orchestrator);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:task-cancel-follow-up"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a long task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* turnRunning();

      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run sleep 150",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* turnRunning();
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;
      const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
      const childTurn = (yield* orchestrator.getThreadProjection(childThreadId)).providerTurns[0]!;
      const now = yield* DateTime.now;
      onInterrupt = Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "interrupted", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
        (event) => Queue.offer(child.events, event),
        { discard: true },
      );

      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:task-cancel-follow-up"),
        requestNamespace: "provider-session:task-cancel-follow-up",
        thread: {
          threadId: parentThreadId,
          providerSessionId: "provider-session:task-cancel-follow-up",
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const sent = yield* service.sendToThread(scope, {
        threadId: childThreadId,
        message: "Also check the logs",
        mode: "queue",
        clientRequestId: "queue-follow-up",
      });
      yield* worker.drain();
      assert.equal(sent.status, "queued");

      const cancelled = yield* service.cancelTask(scope, {
        taskId: task.id,
        clientRequestId: "cancel-task",
      });
      yield* worker.drain();
      assert.equal(cancelled.status, "cancel_requested");

      const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
      assert.equal(
        childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
        "interrupted",
      );
      const followUp = childAfter.runs.find((run) => run.id === sent.runId)!;
      assert.equal(followUp.status, "cancelled");
      assert.isFalse(Orchestrator.threadHasUnfinishedWork(childAfter));
    }).pipe(Effect.provide(layerTest));
  }),
);

// A parent whose turn ended while its delegate keeps running, as t3_thread_list shows it.
const withListedDelegate = <A, E>(
  check: (input: {
    readonly service: OrchestratorMcpService.OrchestratorMcpService["Service"];
    readonly parentThreadId: ThreadId;
    readonly otherThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly listedTaskId: string;
    readonly scopeOf: (threadId: ThreadId) => McpInvocationScope;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const cwd = yield* ProviderReplayHarness.emptyWorkspace;
    const turns: Array<StartedTurn> = [];
    const layerTest = makeLayer(
      cwd,
      makeAdapter(cwd, turns, () => Effect.void),
      new Map(),
    );

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const projectId = ProjectId.make("project:task-listed-delegate");
      const parentThreadId = ThreadId.make("thread:task-listed-delegate-parent");
      const otherThreadId = ThreadId.make("thread:task-listed-delegate-other");
      const { waitFor, turnRunning } = taskEventWaiter(orchestrator);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-other"),
        threadId: otherThreadId,
        projectId,
        title: "Other",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a long task",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* turnRunning();

      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Run sleep 900",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* worker.drain();
      yield* turnRunning();
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;

      // The parent ends its turn while its delegate keeps running.
      const parent = turns.find((entry) => entry.turn.threadId === parentThreadId)!;
      const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
        .providerTurns[0]!;
      const now = yield* DateTime.now;
      yield* Effect.forEach(
        [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...parentTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: parentTurn.providerThreadId,
            providerTurnId: parentTurn.id,
            runOrdinal: parent.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
        (event) => Queue.offer(parent.events, event),
        { discard: true },
      );
      yield* waitFor(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === parentRun.id &&
          event.payload.status !== "running",
      );
      yield* worker.drain();

      const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
        environmentId: EnvironmentId.make("environment:task-listed-delegate"),
        requestNamespace: `provider-session:${threadId}`,
        thread: {
          threadId,
          providerSessionId: `provider-session:${threadId}`,
          providerInstanceId: instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      });
      const owner = scopeOf(parentThreadId);
      const listed = yield* service.listThreads(owner, { allProjects: true });
      const pending = listed.threads.find(
        (thread) => thread.threadId === parentThreadId,
      )!.pendingBackgroundTasks;
      const row = (pending ?? []).find((entry) => entry.childThreadId === task.childThreadId);
      assert.isDefined(row);

      yield* check({
        service,
        parentThreadId,
        otherThreadId,
        taskId: task.id,
        listedTaskId: row!.taskId,
        scopeOf,
      });
    }).pipe(Effect.provide(layerTest));
  });

// The id t3_thread_list shows for a delegate must be one task_status and task_cancel take.
it.effect("task_status takes the id t3_thread_list shows for a running delegate", () =>
  withListedDelegate(({ service, parentThreadId, listedTaskId, scopeOf }) =>
    Effect.gen(function* () {
      const status = yield* service
        .taskStatus(scopeOf(parentThreadId), NodeId.make(listedTaskId))
        .pipe(Effect.result);
      assert.isTrue(
        Result.isSuccess(status),
        `task_status rejected the listed id ${listedTaskId}: ${Result.isFailure(status) ? status.failure.message : ""}`,
      );
    }),
  ),
);

// Only the delegating thread can reach its task. Any other thread is told which thread owns it.
it.effect("task_status from another thread names the thread that owns the task", () =>
  withListedDelegate(({ service, parentThreadId, otherThreadId, taskId, scopeOf }) =>
    Effect.gen(function* () {
      const failure = yield* service.taskStatus(scopeOf(otherThreadId), taskId).pipe(Effect.flip);
      assert.equal(failure.code, "task_not_found");
      assert.include(failure.message, parentThreadId);
    }),
  ),
);

it.effect.each([
  "after the failure reaction",
  "before the failure reaction",
  "before the failure reaction with an unread result",
] as const)(
  "keeps the next provider's prompt queued when a limited task is cancelled %s",
  (timing) => {
    const alternateInstanceId = ProviderInstanceId.make("claude_alternate");
    const adapter = makeAdapter(process.cwd(), [], () => Effect.die("Unexpected interrupt"));
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const parentThreadId = ThreadId.make(`task-cancellation-queue:${timing}`);
      let threadId = parentThreadId;
      const queuedSelection = {
        instanceId: alternateInstanceId,
        model: "gpt-5.5",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        createdBy: "user",
        creationSource: "web",
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Limited queue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${parentThreadId}:send`),
          threadId: parentThreadId,
          messageId: MessageId.make(`${parentThreadId}:send`),
          text: "Delegate this work.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        const [parentRun] = (yield* orchestrator.getThreadProjection(parentThreadId)).runs;
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make(`${parentThreadId}:delegate`),
          parentThreadId,
          parentRunId: parentRun!.id,
          parentNodeId: parentRun!.rootNodeId!,
          task: "Finish the initial delegated turn.",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "settled_only",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const [initialTask] = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        threadId = initialTask!.childThreadId!;
        const [initialRun] = (yield* orchestrator.getThreadProjection(threadId)).runs;
        const occurredAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:initial-completed`),
              type: "run.updated",
              threadId,
              runId: initialRun!.id,
              occurredAt,
              payload: { ...initialRun!, status: "completed", completedAt: occurredAt },
            },
          ],
        });
        yield* TestClock.adjust(1);
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
          "completed",
        );
      }
      const selections = [modelSelection, modelSelection, queuedSelection];
      for (const [index, selection] of selections.entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:${index}`),
          text: `Prompt ${index}`,
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          modelSelection: selection,
          dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
        });
      }
      const [active, limited, available] = (yield* orchestrator.getThreadProjection(
        threadId,
      )).runs.slice(-3);
      assert.isDefined(active);
      assert.isDefined(limited);
      assert.isDefined(available);
      yield* TestClock.adjust(1);
      const now = yield* DateTime.now;
      const messageId = MessageId.make(
        "codemode:session:codemode-00000000-0000-0000-0000-000000000000",
      );
      const notice = {
        source: { kind: "background_task" },
        sourceRunId: active.id,
        outcome: "completed",
        summary: "Codemode task completed",
      } as const;
      const sender = { createdBy: "agent", creationSource: "server" } as const;
      const target = { threadId, runId: active.id, nodeId: active.rootNodeId! };
      const failure = [
        {
          id: EventId.make(`${threadId}:error`),
          type: "turn-item.updated",
          threadId,
          runId: active.id,
          nodeId: active.rootNodeId!,
          providerInstanceId: active.providerInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${threadId}:error`),
            type: "error",
            threadId,
            runId: active.id,
            nodeId: active.rootNodeId!,
            providerThreadId: active.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "failed",
            title: "Usage limit",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure: {
              class: "usage_limit",
              message: "Usage limit reached",
              code: "usage_limit",
              retryable: null,
            },
          },
        },
        {
          id: EventId.make(`${threadId}:failed`),
          type: "run.updated",
          threadId,
          runId: active.id,
          providerInstanceId: active.providerInstanceId,
          occurredAt: now,
          payload: { ...active, status: "failed", completedAt: now },
        },
      ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
      assert.isDefined(limited.delegatedTaskId);
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (candidate) => candidate.id === limited.delegatedTaskId,
      );
      assert.isDefined(task);
      const drainRunReactions = (label: string) =>
        Effect.gen(function* () {
          const barrierId = ThreadId.make(`${threadId}:${label}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${barrierId}:create`),
            threadId: barrierId,
            createdBy: "user",
            creationSource: "web",
            projectId: ProjectId.make(`${parentThreadId}:project`),
            title: "Reaction barrier",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: process.cwd(),
          });
          for (const mode of ["start_immediately", "queue_after_active"] as const) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${barrierId}:${mode}`),
              threadId: barrierId,
              messageId: MessageId.make(`${barrierId}:${mode}`),
              text: mode,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: mode },
            });
          }
          const [first, next] = (yield* orchestrator.getThreadProjection(barrierId)).runs;
          assert.isDefined(first);
          assert.isDefined(next);
          const occurredAt = yield* DateTime.now;
          const observed = yield* Stream.runHead(
            eventSink
              .stream({ threadId: barrierId, eventType: "run.updated" })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.id === next.id &&
                    event.payload.status === "starting",
                ),
              ),
          ).pipe(Effect.forkScoped);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${barrierId}:completed`),
                type: "run.updated",
                threadId: barrierId,
                runId: first.id,
                occurredAt,
                payload: { ...first, status: "completed", completedAt: occurredAt },
              },
            ],
          });
          yield* Fiber.join(observed);
        });
      const commandId = CommandId.make(`${threadId}:cancel-task`);
      if (timing !== "after the failure reaction") {
        const pending: ReadonlyArray<OrchestrationV2DomainEvent> =
          timing === "before the failure reaction with an unread result"
            ? [
                {
                  id: EventId.make(`${threadId}:pending-message`),
                  type: "message.updated",
                  ...target,
                  occurredAt: now,
                  payload: {
                    ...target,
                    ...sender,
                    id: messageId,
                    role: "user",
                    notification: notice,
                    text: notice.summary,
                    attachments: [],
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                },
                {
                  id: EventId.make(`${threadId}:pending-notice`),
                  type: "turn-item.updated",
                  ...target,
                  occurredAt: now,
                  payload: {
                    ...target,
                    ...sender,
                    ...notice,
                    id: derive.userTurnItem({ messageId }),
                    type: "notification",
                    providerThreadId: active.providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1,
                    status: "pending",
                    title: null,
                    startedAt: now,
                    completedAt: null,
                    updatedAt: now,
                  },
                },
              ]
            : [];
        yield* eventSink.write({
          commandId,
          events: [
            ...pending,
            ...failure,
            {
              id: EventId.make(`${threadId}:cancelled`),
              type: "run.updated",
              threadId,
              runId: limited.id,
              providerInstanceId: limited.providerInstanceId,
              occurredAt: now,
              payload: { ...limited, status: "cancelled", completedAt: now },
            },
            {
              id: EventId.make(`${threadId}:task-cancelled`),
              type: "subagent.updated",
              threadId: parentThreadId,
              occurredAt: now,
              payload: { ...task, cancelledRunId: limited.id, updatedAt: now },
            },
          ],
        });
      } else {
        yield* eventSink.write({ events: failure });
        yield* drainRunReactions("failure");
        yield* orchestrator.cancelDelegatedTask({
          parentThreadId,
          taskId: task.id,
          command: { type: "thread.stop", commandId, threadId },
          stopDescendants: () => Effect.die("Queued cancellation must not stop descendants"),
        });
      }
      yield* drainRunReactions("cancellation");
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === limited.id)?.status, "cancelled");
      assert.equal(after.runs.find((run) => run.id === available.id)?.status, "queued");
      assert.notEqual(after.runs.find((run) => run.id === available.id)?.queueHeld, true);
      if (timing === "before the failure reaction with an unread result") {
        const requeued = after.runs.find((run) => run.userMessageId === messageId);
        assert.equal(requeued?.status, "queued");
        assert.notEqual(requeued?.queueHeld, true);
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "queued-task-cancellation" },
          ProviderAdapterRegistry.layerFromAdapters([
            adapter,
            { ...adapter, instanceId: alternateInstanceId },
          ]),
          {
            databaseLayer: Sqlite.layerMemory,
            runEffectWorker: false,
            workspace: process.cwd(),
            vcsProcessLayer: layerNoRepositoryGit,
          },
        ).pipe(
          Layer.provide(
            Layer.effect(
              ForkHooks,
              Effect.gen(function* () {
                return { ...(yield* ForkHooks), codemodeTasks: yield* makeCodemodeTasks };
              }),
            ).pipe(Layer.provide(ForkHooks.noop)),
          ),
        ),
      ),
    );
  },
);
