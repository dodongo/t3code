import { codemodeOriginId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ThreadId,
  TurnItemId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  ProviderSessionId,
  RunId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as TestClock from "effect/testing/TestClock";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { scope, threadId } from "../../mcp/toolkits/core.test-support.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Recovery from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import { freshDatabase } from "../../../testkit/FreshDatabase.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { makeCodemodeTasks } from "../mcp/codemodeTasks.ts";

const stores = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(freshDatabase),
  Layer.provideMerge(
    Layer.effect(
      ForkHooks,
      Effect.gen(function* () {
        return { ...(yield* ForkHooks), codemodeTasks: yield* makeCodemodeTasks };
      }),
    ).pipe(Layer.provide(ForkHooks.noop)),
  ),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provide(ThreadViewers.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const providerInstanceId = ProviderInstanceId.make("codex-stack");
const id = ProviderThreadId.make("provider:thread");
const runId = RunId.make("run:mcp-test");
const taskId = "codemode-00000000-0000-0000-0000-000000000000";
const running = { taskId, status: "running", timeoutMs: 250 };
const success = { taskId, status: "succeeded", text: "hello" };

const setup = ({ failures = 0, pausePublication = 0, instance = "codex-stack" } = {}) =>
  Effect.gen(function* () {
    const providerInstanceId = ProviderInstanceId.make(instance);
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const { codemodeTasks } = yield* ForkHooks;
    if (!codemodeTasks) return yield* Effect.die("missing task hooks");
    const messages: unknown[] = [];
    const credentials = { valid: true, checks: 0 };
    const published = yield* Deferred.make<void>();
    const handle = codemodeTasks.bind({
      sink: {
        writeIfProviderThreadUnchanged: (change) =>
          sink.writeIfProviderThreadUnchanged(change).pipe(
            Effect.tap(() => {
              if (--pausePublication !== 0) return Effect.void;
              return Deferred.succeed(published, undefined).pipe(Effect.andThen(Effect.never));
            }),
          ),
      },
      projections,
      ids,
      threads: {
        dispatch: (command) => {
          if (failures > 0) {
            failures--;
            return Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              }),
            );
          }
          messages.push(command);
          return Effect.succeed({ sequence: 1, storedEvents: [] });
        },
      },
    });
    const now = yield* DateTime.now;
    const driver = ProviderDriverKind.make("codex");
    const { thread } = idleThreadProjection({
      ...liveThreadShell(threadId),
      providerInstanceId,
      activeProviderThreadId: id,
    });
    const provider: OrchestrationV2ProviderThread = {
      id,
      driver,
      providerInstanceId,
      providerSessionId: ProviderSessionId.make("session-test"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    const update = {
      id: EventId.make("provider"),
      type: "provider-thread.updated",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: provider,
    } as const;
    yield* sink.write({
      events: [
        {
          id: EventId.make("created"),
          threadId,
          occurredAt: now,
          type: "thread.created",
          payload: thread,
        },
        update,
        {
          id: EventId.make("started"),
          threadId,
          occurredAt: now,
          type: "run.created",
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: id,
            userMessageId: MessageId.make("prompt"),
            rootNodeId: NodeId.make("node:test"),
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    const request = (body: unknown, providerSessionId = "owner", token?: string) =>
      handle(
        HttpServerRequest.fromWeb(
          new Request("http://localhost/mcp", {
            method: "POST",
            ...(token ? { headers: { "x-t3-codemode-owner": token } } : {}),
            body: JSON.stringify(body),
          }),
        ),
        { ...scope, thread: { threadId, providerSessionId, providerInstanceId } },
        Effect.sync(() => {
          credentials.checks++;
          return credentials.valid;
        }),
      );
    const post = (body: unknown, owner?: string) =>
      request(body, owner).pipe(Effect.map((response) => response.status));
    const pending = projections
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(Effect.map((records) => records.providerThreads[0]?.pendingBackgroundTasks));
    const stop = (runId: RunId) => {
      const nodeId = NodeId.make("node:test");
      return sink.write({
        events: [
          {
            id: EventId.make("interrupt"),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId,
            providerInstanceId,
            occurredAt: now,
            payload: {
              type: "run_interrupt_request",
              id: ids.derive.runSignalTurnItem({ runId, signal: "interrupt-request" }),
              threadId,
              runId,
              nodeId,
              providerThreadId: id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: "Interrupt requested",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              message: "Stop",
            },
          },
        ],
      });
    };
    return {
      stop,
      codemodeTasks,
      credentials,
      messages,
      now,
      pending,
      post,
      projections,
      provider,
      published,
      request,
      sink,
      update,
    };
  });

const resultQueue = Effect.gen(function* () {
  const context = yield* setup();
  const { now, projections } = context;
  const {
    runs: [run],
  } = yield* projections.getThreadRecords(threadId, ["runs"]);
  if (!run) return yield* Effect.die("missing run");
  const results = [
    { taskId, outcome: "completed" },
    { taskId: taskId.slice(0, -1) + "1", outcome: "failed" },
  ] as const;
  const messages = results.map(({ taskId, outcome }, i) => ({
    id: MessageId.make(`codemode:session-test:${taskId}`),
    threadId,
    runId: RunId.make(`wake-${i}`),
    nodeId: null,
    createdBy: "agent" as const,
    creationSource: "server" as const,
    role: "user" as const,
    text: `Codemode ${taskId} ${outcome}:\nresult`,
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
    notification: {
      source: { kind: "background_task" as const },
      sourceRunId: runId,
      outcome,
      summary: outcome,
    },
  }));
  const runs = messages.map((message, i) => ({
    ...run,
    id: message.runId,
    userMessageId: message.id,
    status: "queued" as const,
    ordinal: i + 2,
    startedAt: null,
    queuePosition: i + 2,
  }));
  return { ...context, source: run, results, messages, runs };
});

it.effect.each([
  "shutdown",
  "crash",
  "disabled",
  "held",
  "stale",
  "user",
  "stopped",
  "accepted",
] as const)(
  "restart after %s retries only the unaccepted Codemode head and preserves queue holds",
  (scenario) =>
    Effect.gen(function* () {
      const { source, messages, now, projections, runs, stop, update } = yield* resultQueue;
      const attempt = RunAttemptId.make("attempt:notice");
      const nodeId = NodeId.make("node:notice");
      if (scenario === "stale") {
        yield* projections.apply({
          ...update,
          id: EventId.make("rebound"),
          payload: { ...update.payload, providerSessionId: ProviderSessionId.make("new") },
        });
      }
      const recovery = yield* Recovery.make;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* projections.apply({
        id: EventId.make("finished"),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: { ...source, status: "completed", completedAt: now },
      });
      for (const [i, message] of messages.entries()) {
        const run = runs[i]!;
        yield* projections.apply({
          id: EventId.make(`wake:${i}`),
          type: "run.created",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            i === 0
              ? {
                  ...run,
                  status: "starting",
                  queuePosition: null,
                  activeAttemptId: attempt,
                  rootNodeId: nodeId,
                }
              : { ...run, queueHeld: scenario === "held" },
        });
        yield* projections.apply({
          id: EventId.make(`notice:${i}`),
          type: "message.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            scenario === "user" && i === 1
              ? { ...message, createdBy: "user", creationSource: "web", notification: undefined }
              : message,
        });
      }
      if (scenario === "stopped") yield* stop(runs[0]!.id);
      const providerTurnId = ProviderTurnId.make("turn:notice");
      yield* projections.apply({
        id: EventId.make("attempt"),
        type: "run-attempt.created",
        threadId,
        runId: runs[0]!.id,
        occurredAt: now,
        payload: {
          id: attempt,
          runId: runs[0]!.id,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId,
          providerThreadId: id,
          providerTurnId: scenario === "accepted" ? providerTurnId : null,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      if (scenario === "accepted") {
        yield* projections.apply({
          id: EventId.make("accepted"),
          type: "provider-turn.updated",
          threadId,
          runId: runs[0]!.id,
          occurredAt: now,
          payload: {
            id: providerTurnId,
            providerThreadId: id,
            nodeId,
            runAttemptId: attempt,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });
      }
      if (scenario !== "crash") {
        yield* recovery.prepareForShutdown;
        yield* recovery.reconcile("shutdown");
      }
      yield* TestClock.adjust("1 second");
      yield* recovery.recover;
      if (scenario === "crash") {
        yield* TestClock.adjust("1 second");
        yield* recovery.recover;
      }
      const retry = !["disabled", "stale", "stopped", "accepted"].includes(scenario);
      const state = yield* projections.getThreadRecords(threadId, ["runs"]);
      expect(state.runs.map((run) => run.status)).toEqual([
        "completed",
        retry ? "starting" : "cancelled",
        "queued",
      ]);
      expect(state.runs[2]?.queueHeld).toBe(!retry || scenario === "held" || scenario === "user");
      const pending = yield* outbox.listByCommandId(
        CommandId.make(`command:restart-resend:${runs[0]!.id}`),
      );
      expect(
        pending.filter((effect) => effect.status === "pending").map((effect) => effect.request),
      ).toEqual(retry ? [{ type: "provider-turn.start", runId: runs[0]!.id }] : []);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          stores,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: scenario !== "disabled" }),
          EffectOutbox.layer,
        ).pipe(Layer.provideMerge(freshDatabase)),
      ),
    ),
);

it.effect("keeps each task's identity and outcome when batching queued results", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, runs, results } = yield* resultQueue;
    const batch = codemodeTasks.batchQueuedResults({ messages, runs }, runs[0]!);
    expect(batch?.message.text).toBe(messages.map(({ text }) => text).join("\n\n"));
    expect(batch?.message.notification).toMatchObject({
      outcome: "failed",
      codemodeResults: results,
    });
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("binds an inline invocation to exactly its own Codemode lease across handoff", () =>
  Effect.gen(function* () {
    const { codemodeTasks, request, post } = yield* setup();
    const prepare = { ...running, status: "prepare", timeoutMs: 60000 };
    const lost = (yield* request(prepare)).headers["x-t3-codemode-owner"]!;
    const token = (yield* request(prepare)).headers["x-t3-codemode-owner"]!;
    const caller = {
      ...scope,
      thread: { threadId, providerSessionId: "owner", providerInstanceId },
    };
    expect(codemodeTasks.resolveOwner(lost, caller, 0)).toBeUndefined();
    const owner = codemodeTasks.resolveOwner(token, caller, 0)!;
    expect(owner.runId).toBe(runId);
    expect(owner.state(0)).toBe("inline");
    expect(
      codemodeTasks.resolveOwner(
        token,
        { ...caller, thread: { ...caller.thread, providerSessionId: "other" } },
        0,
      ),
    ).toBeUndefined();
    expect((yield* request(running, "other", token)).status).toBe(409);
    yield* TestClock.adjust("31 seconds");
    expect((yield* request(running, "owner", token)).status).toBe(200);
    expect(owner.state(31000)).toBe("running");
    expect(owner.state(60000)).toBe("closed");
    expect(yield* post(success)).toBe(204);
    expect(owner.state(31000)).toBe("closed");
    const next = (yield* request(prepare)).headers["x-t3-codemode-owner"]!;
    expect(next).not.toBe(token);
    const pipeOwner = codemodeTasks.resolveOwner(next, caller, 31000)!;
    expect((yield* request({ taskId, status: "release" }, "owner", next)).status).toBe(204);
    expect(codemodeTasks.resolveOwner(next, caller, 31000)).toBeUndefined();
    expect(pipeOwner.state(31000)).toBe("closed");
    expect(pipeOwner.state(31000, true)).toBe("inline");
    expect(owner.state(31000, true)).toBe("closed");
    expect((yield* request(running, "owner", token)).status).toBe(409);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("keeps Codemode work across provider updates and queues one result to its owner", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, pending, post, projections, provider, sink, update } =
      yield* setup();
    expect(yield* projections.getThreadShell(threadId)).toMatchObject({
      activeRunId: runId,
      activeProviderThreadId: id,
      archivedAt: null,
      deletedAt: null,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["providerThreads"])).providerThreads,
    ).toMatchObject([{ id, status: "active", providerInstanceId }]);
    expect(yield* post({})).toBe(400);
    expect(yield* post(running)).toBe(200);
    expect(yield* post(running)).toBe(409);
    expect(yield* post(success, "other")).toBe(404);
    expect(codemodeTasks.pending(threadId)).toBe(true);
    expect(codemodeTasks.pendingForSession(ProviderSessionId.make("session-test"))).toBe(true);
    expect(codemodeTasks.pendingForSession(ProviderSessionId.make("another"))).toBe(false);
    expect(codemodeTasks.pendingForProviderThread(provider)).toBe(true);
    expect(
      codemodeTasks.pendingForProviderThread({ ...provider, id: ProviderThreadId.make("other") }),
    ).toBe(false);
    expect(
      codemodeTasks.pendingForProviderThread({
        ...provider,
        providerSessionId: ProviderSessionId.make("other"),
      }),
    ).toBe(false);
    expect(
      codemodeTasks.pendingForProviderThread({ ...provider, appThreadId: ThreadId.make("other") }),
    ).toBe(false);
    yield* sink.write({
      events: [{ ...update, id: EventId.make("idle"), payload: { ...provider, status: "idle" } }],
    });
    expect(yield* pending).toMatchObject([{ taskId, runId, awaited: true }]);
    expect(yield* post(success)).toBe(204);
    expect(yield* post(success)).toBe(404);
    expect(messages).toMatchObject([
      {
        threadId,
        type: "message.dispatch",
        messageId: `codemode:${provider.providerSessionId}:${taskId}`,
        text: `Codemode ${taskId} completed:\nhello`,
        notification: { sourceRunId: runId, outcome: "completed" },
        dispatchMode: { type: "queue_after_active" },
      },
    ]);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(codemodeTasks.pendingForSession(ProviderSessionId.make("session-test"))).toBe(false);
    expect(yield* pending).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("keeps a pending script addressable when a bounded snapshot folds its launch", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, now, pending, post, projections, provider, sink, update } =
      yield* setup();
    expect(yield* post(running)).toBe(200);
    const launch = TurnItemId.make("call-42");
    const {
      runs: [run],
    } = yield* projections.getThreadRecords(threadId, ["runs"]);
    if (!run) return yield* Effect.die("missing run");
    yield* sink.write({
      events: [
        {
          ...update,
          type: "turn-item.updated",
          id: EventId.make("prompt"),
          runId,
          payload: {
            id: TurnItemId.make("prompt"),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Prompt",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("prompt"),
            inputIntent: "turn_start",
            text: "Run tasks",
            attachments: [],
          },
        },
        ...Array.from({ length: 160 }, (_, index) => ({
          ...update,
          type: "turn-item.updated" as const,
          id: EventId.make(`evt-${index}`),
          runId,
          payload: {
            type: "dynamic_tool" as const,
            id: TurnItemId.make(`call-${index}`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 2,
            status: "completed" as const,
            title: "Codemode",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            toolName: "codemode.codemode",
            input: { code: `return ${index}` },
            output: [{ type: "text", text: index === 42 ? `Background task ${taskId}` : "ok" }],
          },
        })),
      ],
    });
    yield* sink.write({
      events: [
        { ...update, id: EventId.make("idle"), payload: { ...provider, status: "idle" } },
        {
          ...update,
          id: EventId.make("done"),
          type: "run.updated",
          runId,
          payload: { ...run, status: "completed", completedAt: now },
        },
      ],
    });
    const snapshot = yield* projections.getThreadSnapshotWindow(threadId, {
      rowLimit: 150,
      userTurnLimit: 10,
      deferWork: "turn",
    });
    expect(snapshot.projection.turnItems.some((item) => item.id === launch)).toBe(false);
    expect(yield* pending).toMatchObject([{ taskId, itemId: launch, description: "return 42" }]);
    expect(codemodeTasks.hasProviderTasks(codemodeTasks.overlay(provider))).toBe(false);
    expect(yield* post(success)).toBe(204);
    expect(messages).toMatchObject([
      {
        text: `Codemode ${taskId} completed:\nhello`,
        notification: { summary: `Codemode ${codemodeOriginId(launch)} completed` },
      },
    ]);
    expect(yield* pending).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

const opened = { ...running, startedAtMs: 1000, stopAck: true };
const target = { threadId, runId, taskId };
const stopped = { taskId, status: "stopped" };

it.effect.each(["codex-stack", "claudeAgent", "pi", "antigravity"])(
  "stops one %s lease after cleanup without waking the parent or stopping siblings",
  (instance) =>
    Effect.gen(function* () {
      yield* TestClock.adjust(31000);
      const { codemodeTasks, messages, pending, request, post, provider } = yield* setup({
        instance,
      });
      const lease = yield* request(opened);
      expect(lease.status).toBe(200);
      if (lease.body._tag !== "Stream") return yield* Effect.die("missing task lease");
      const siblingId = taskId.slice(0, -1) + "1";
      expect(yield* post({ ...opened, taskId: siblingId })).toBe(200);
      expect(yield* pending).toMatchObject([
        {
          taskId,
          runId,
          kind: "background_task",
          startedAt: "1970-01-01T00:00:01.000Z",
          canStop: true,
        },
        { taskId: siblingId, canStop: true },
      ]);
      expect(codemodeTasks.hasProviderTasks(codemodeTasks.overlay(provider))).toBe(false);
      expect(yield* post(stopped)).toBe(409);
      expect(yield* codemodeTasks.stopTask({ ...target, threadId: ThreadId.make("other") })).toBe(
        "not_running",
      );
      expect(yield* codemodeTasks.stopTask({ ...target, runId: RunId.make("stale") })).toBe(
        "not_running",
      );
      expect(yield* codemodeTasks.stopTask({ ...target, taskId: "other" })).toBe("not_running");
      const stop = yield* Effect.forkScoped(codemodeTasks.stopTask(target));
      yield* Stream.runDrain(lease.body.stream.pipe(Stream.orDie));
      expect(yield* post(stopped, "other")).toBe(404);
      expect(stop.pollUnsafe()).toBeUndefined();
      expect(yield* pending).toHaveLength(2);
      expect(yield* post(stopped)).toBe(204);
      expect(yield* Fiber.join(stop)).toBe("stopped");
      expect(yield* codemodeTasks.stopTask(target)).toBe("not_running");
      expect(yield* post(success)).toBe(404);
      expect(messages).toEqual([]);
      expect(yield* pending).toMatchObject([{ taskId: siblingId }]);
      expect(yield* post({ ...success, taskId: siblingId })).toBe(204);
      expect(messages).toHaveLength(1);
      expect(yield* pending).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("does not claim a targeted stop without a worker acknowledgement", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, pending, request } = yield* setup();
    const lease = yield* request(opened);
    if (lease.body._tag !== "Stream") return yield* Effect.die("missing task lease");
    const stop = yield* Effect.forkScoped(codemodeTasks.stopTask(target));
    yield* Stream.runDrain(lease.body.stream.pipe(Stream.orDie));
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(stop)).toBe("unconfirmed");
    expect(yield* pending).toEqual([]);
    expect(messages).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("serializes a terminal delivery racing two stops and suppresses its wake", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, request, post } = yield* setup();
    const lease = yield* request(opened);
    if (lease.body._tag !== "Stream") return yield* Effect.die("missing task lease");
    const stop = yield* Effect.forkScoped(codemodeTasks.stopTask(target));
    const repeat = yield* Effect.forkScoped(codemodeTasks.stopTask(target));
    yield* Stream.runDrain(lease.body.stream.pipe(Stream.orDie));
    expect(yield* post(success)).toBe(204);
    expect(yield* Fiber.join(stop)).toBe("stopped");
    expect(yield* Fiber.join(repeat)).toBe("stopped");
    expect(messages).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("retains the task across HTTP teardown even when the stopping client disconnects", () =>
  Effect.gen(function* () {
    const { codemodeTasks, pending, request, post, messages, published } = yield* setup({
      pausePublication: 2,
    });
    const registered = yield* Deferred.make<void>();
    const lease = yield* Effect.forkScoped(
      Effect.scoped(
        Effect.gen(function* () {
          const response = yield* request(opened);
          if (response.body._tag !== "Stream") return yield* Effect.die("missing task lease");
          yield* Deferred.succeed(registered, undefined);
          yield* Stream.runDrain(response.body.stream.pipe(Stream.orDie));
        }),
      ),
    );
    yield* Deferred.await(registered);
    const stop = yield* Effect.forkScoped(codemodeTasks.stopTask(target));
    yield* Fiber.join(lease);
    const interrupt = yield* Effect.forkScoped(Fiber.interrupt(stop));
    yield* Effect.yieldNow;
    expect(codemodeTasks.pending(threadId)).toBe(true);
    const sibling = yield* Effect.forkScoped(
      Effect.scoped(request({ ...opened, taskId: taskId.slice(0, -1) + "1" })),
    );
    yield* Deferred.await(published);
    expect(yield* post(stopped)).toBe(204);
    yield* TestClock.adjust(1);
    expect(interrupt.pollUnsafe()).toBeUndefined();
    expect(yield* pending).toHaveLength(2);
    yield* Fiber.interrupt(sibling);
    yield* Fiber.join(interrupt);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(yield* pending).toEqual([]);
    expect(messages).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("accepts scoped TaskStop only from a matching Pi credential", () =>
  Effect.gen(function* () {
    const { messages, request, post } = yield* setup({ instance: "pi" });
    const lease = yield* request(opened);
    if (lease.body._tag !== "Stream") return yield* Effect.die("missing task lease");
    const body = { taskId, status: "stop" };
    expect(yield* post(body, "other")).toBe(404);
    const stop = yield* Effect.forkScoped(post(body));
    yield* Stream.runDrain(lease.body.stream.pipe(Stream.orDie));
    expect(yield* post(stopped)).toBe(204);
    expect(yield* Fiber.join(stop)).toBe(204);
    expect(messages).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("keeps old workers and other providers out of the targeted control protocol", () =>
  Effect.gen(function* () {
    const { codemodeTasks, post, pending } = yield* setup();
    expect(yield* post(running)).toBe(200);
    expect(yield* pending).toMatchObject([{ taskId: running.taskId }]);
    expect((yield* pending)?.[0]).not.toHaveProperty("canStop");
    expect(yield* codemodeTasks.stopTask(target)).toBe("unsupported");
    expect(yield* post({ taskId, status: "stop" })).toBe(403);
    expect(yield* post(success)).toBe(204);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("clears a registration if the request closes before streaming", () =>
  Effect.gen(function* () {
    const { codemodeTasks, pending, request } = yield* setup();
    expect((yield* Effect.scoped(request(running))).status).toBe(200);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(yield* pending).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("clears a registration interrupted during publication", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, pending, published, request } = yield* setup({
      pausePublication: 1,
    });
    const registering = yield* Effect.forkScoped(Effect.scoped(request(running)));
    yield* Deferred.await(published);
    expect(yield* pending).toHaveLength(1);
    yield* Fiber.interrupt(registering);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(yield* pending).toEqual([]);
    expect(messages).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("ignores only HTTP-only rosters when deciding to keep the provider stream", () =>
  Effect.gen(function* () {
    const { codemodeTasks, post, provider } = yield* setup();
    expect(yield* post(running)).toBe(200);
    const active = codemodeTasks.overlay(provider);
    expect(active.pendingBackgroundTasks).toMatchObject([{ taskId }]);
    expect(codemodeTasks.hasProviderTasks(active)).toBe(false);
    expect(
      codemodeTasks.hasProviderTasks({
        ...active,
        providerInstanceId: ProviderInstanceId.make("other"),
      }),
    ).toBe(true);
    expect(
      codemodeTasks.hasProviderTasks({
        ...active,
        pendingBackgroundTasks: [
          ...(active.pendingBackgroundTasks ?? []),
          { taskId: "native", kind: "background_task" },
        ],
      }),
    ).toBe(true);
    expect(yield* post(success)).toBe(204);
    expect(codemodeTasks.hasProviderTasks(active)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect.each([true, false])(
  "renews the credential only for a live delivery lease (valid: %s)",
  (valid) =>
    Effect.gen(function* () {
      const { codemodeTasks, credentials, post, request } = yield* setup();
      const lease = yield* request({ ...running, timeoutMs: 2147483647 });
      if (lease.body._tag !== "Stream") return yield* Effect.die("missing delivery lease");
      const drain = yield* Effect.forkScoped(Stream.runDrain(lease.body.stream.pipe(Stream.orDie)));
      yield* TestClock.adjust("1 hour");
      expect(credentials.checks).toBe(1);
      credentials.valid = valid;
      yield* TestClock.adjust("1 hour");
      expect(codemodeTasks.pending(threadId)).toBe(valid);
      expect(yield* post(success)).toBe(valid ? 204 : 404);
      yield* Fiber.join(drain);
      yield* TestClock.adjust("1 hour");
      expect(credentials.checks).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("fails work that misses its delivery deadline", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, request } = yield* setup();
    const deadline = yield* request(running);
    if (deadline.body._tag !== "Stream")
      return yield* Effect.die("missing delivery deadline stream");
    const expiring = yield* Effect.forkScoped(
      Stream.runDrain(deadline.body.stream.pipe(Stream.orDie)),
    );
    yield* TestClock.adjust(60251);
    yield* Fiber.join(expiring);
    expect(messages[0]).toMatchObject({ notification: { sourceRunId: runId, outcome: "failed" } });
    expect(codemodeTasks.pending(threadId)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("publishes concurrent task changes and clears a burst with one write", () =>
  Effect.gen(function* () {
    const { codemodeTasks, pending, post, sink } = yield* setup();
    const burst = Array.from({ length: 6 }, (_, i) => taskId.slice(0, -1) + (i + 3));
    const writes = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* Effect.forEach(burst, (id) => post({ ...running, taskId: id }));
        expect(yield* pending).toHaveLength(6);
        const sequence = yield* sink.latestSequence({ threadId });
        codemodeTasks.stop(threadId);
        return sequence;
      }),
    );
    yield* TestClock.adjust(1);
    expect(yield* pending).toEqual([]);
    expect(yield* sink.latestSequence({ threadId })).toBe(writes + 1);
    const starts = yield* Effect.forEach(burst, (taskId) => post({ ...running, taskId }), {
      concurrency: "unbounded",
    });
    expect(starts).toEqual(Array(6).fill(200));
    expect(yield* pending).toHaveLength(6);
    const finishes = yield* Effect.forEach(burst, (taskId) => post({ ...success, taskId }), {
      concurrency: "unbounded",
    });
    expect(finishes).toEqual(Array(6).fill(204));
    expect(yield* pending).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("releases a slot at the per-thread limit after completion", () =>
  Effect.gen(function* () {
    const { codemodeTasks, pending, post } = yield* setup();
    for (let n = 0; n < 16; n++) {
      expect(yield* post({ ...running, taskId: taskId.slice(0, -1) + n.toString(16) })).toBe(200);
    }
    const next = { ...running, taskId: taskId.slice(0, -2) + "10" };
    expect(yield* post(next)).toBe(429);
    expect(yield* pending).toHaveLength(16);
    expect(yield* post(success)).toBe(204);
    expect(yield* post(next)).toBe(200);
    expect(yield* pending).toHaveLength(16);
    codemodeTasks.stop(threadId);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("keeps a running script when a queued message starts in the same session", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, pending, post, provider, request, sink, update } =
      yield* setup();
    const response = yield* request(running);
    if (response.body._tag !== "Stream") return yield* Effect.die("missing task lease");
    const lease = yield* Stream.runDrain(response.body.stream.pipe(Stream.orDie)).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* sink.write({
      events: [
        {
          ...update,
          id: EventId.make("queued-start"),
          payload: { ...provider, status: "not_loaded" },
        },
      ],
    });
    yield* TestClock.adjust(1);
    expect(lease.pollUnsafe()).toBeUndefined();
    expect(codemodeTasks.pendingForSession(ProviderSessionId.make("session-test"))).toBe(true);
    expect(yield* pending).toMatchObject([{ taskId, runId, awaited: true }]);
    expect(yield* post(success)).toBe(204);
    expect(messages).toMatchObject([
      { text: `Codemode ${taskId} completed:\nhello`, notification: { outcome: "completed" } },
    ]);
    yield* Fiber.join(lease);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(yield* pending).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("releases a running script when a queued message starts in a new session", () =>
  Effect.gen(function* () {
    const { codemodeTasks, post, provider, sink, update } = yield* setup();
    expect(yield* post(running)).toBe(200);
    yield* sink.write({
      events: [
        {
          ...update,
          id: EventId.make("replaced"),
          payload: {
            ...provider,
            providerSessionId: ProviderSessionId.make("replacement"),
            status: "not_loaded",
          },
        },
      ],
    });
    expect(codemodeTasks.pending(threadId)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect.each(["archived", "error"] as const)(
  "releases a running script when its provider thread is %s",
  (status) =>
    Effect.gen(function* () {
      const { codemodeTasks, post, provider, sink, update } = yield* setup();
      expect(yield* post(running)).toBe(200);
      yield* sink.write({
        events: [{ ...update, id: EventId.make(status), payload: { ...provider, status } }],
      });
      expect(codemodeTasks.pending(threadId)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("releases the session when the provider closes", () =>
  Effect.gen(function* () {
    const { codemodeTasks, post, provider, sink, update } = yield* setup();
    expect(yield* post(running)).toBe(200);
    yield* sink.write({
      events: [
        { ...update, id: EventId.make("closed"), payload: { ...provider, status: "closed" } },
      ],
    });
    expect(codemodeTasks.pending(threadId)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("accepts the same timeout range as the Codemode worker", () =>
  Effect.gen(function* () {
    const { post } = yield* setup();
    expect(yield* post({ ...running, timeoutMs: 2147483648 })).toBe(400);
    expect(yield* post({ ...running, timeoutMs: 2147483647 })).toBe(200);
    expect(yield* post(success)).toBe(204);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect.each([0, 3])(
  "reports a broken lease once after %i failed delivery attempts",
  (attempts) =>
    Effect.gen(function* () {
      const { codemodeTasks, messages, pending, post, request } = yield* setup({
        failures: attempts,
      });
      const disconnected = yield* request(running);
      if (disconnected.body._tag !== "Stream") return yield* Effect.die("missing task lease");
      for (let i = 0; i < attempts; i++) expect(yield* post(success)).toBe(503);
      expect(codemodeTasks.pending(threadId)).toBe(true);
      yield* Stream.runHead(disconnected.body.stream.pipe(Stream.orDie));
      expect(codemodeTasks.pending(threadId)).toBe(false);
      expect(messages[0]).toMatchObject({
        notification: { sourceRunId: runId, outcome: "failed" },
      });
      expect(yield* pending).toEqual([]);
      yield* TestClock.adjust(60251);
      expect(messages).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("stops work for the matching credential only", () =>
  Effect.gen(function* () {
    const { codemodeTasks, post } = yield* setup();
    expect(yield* post(running)).toBe(200);
    codemodeTasks.stop(threadId, "another-session");
    expect(codemodeTasks.pending(threadId)).toBe(true);
    codemodeTasks.stop(threadId, "owner");
    expect(codemodeTasks.pending(threadId)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);

it.effect("closes the lease without a notification when the run is stopped", () =>
  Effect.gen(function* () {
    const { codemodeTasks, messages, pending, post, request, stop } = yield* setup();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stopped = { ...running, taskId: taskId.slice(0, -1) + "2" };
        const lease = yield* request(stopped);
        yield* stop(runId);
        expect(codemodeTasks.pending(threadId)).toBe(false);
        expect(lease.status).toBe(200);
        if (lease.body._tag !== "Stream") return yield* Effect.die("missing cancellation stream");
        yield* Stream.runDrain(lease.body.stream.pipe(Stream.orDie));
        expect(yield* post({ ...success, taskId: stopped.taskId })).toBe(404);
      }),
    );
    yield* TestClock.adjust(60251);
    expect(messages).toHaveLength(0);
    expect(yield* pending).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);
