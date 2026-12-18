import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderSessionId,
  RunId,
  ProviderInstanceId,
  ProviderDriverKind,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { HttpServerRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { idleThreadProjection, liveThreadShell } from "../../mcp/McpToolAccess.testkit.ts";
import { scope, threadId } from "../../mcp/toolkits/core.test-support.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import { OrchestratorDispatchError } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadViewers from "../../orchestration-v2/ThreadViewers.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ForkHooks } from "../ForkHooks.ts";
import { makeCodemodeTasks } from "../mcp/codemodeTasks.ts";

const stores = EventSink.layer.pipe(
  Layer.provideMerge(Layer.merge(EventStore.layer, ProjectionStore.layer)),
  Layer.provide(Sqlite.layerMemory),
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

it.effect("keeps Codemode work across provider updates and queues one result to its owner", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const { codemodeTasks } = yield* ForkHooks;
    if (!codemodeTasks) return yield* Effect.die("missing task hooks");
    const messages: unknown[] = [];
    let failures = 0;
    let pausePublication = false;
    const published = yield* Deferred.make<void>();
    const handle = codemodeTasks.bind({
      sink: {
        writeIfProviderThreadUnchanged: (change) =>
          sink.writeIfProviderThreadUnchanged(change).pipe(
            Effect.tap(() => {
              if (!pausePublication) return Effect.void;
              pausePublication = false;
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
    const providerInstanceId = ProviderInstanceId.make("codex-stack");
    const driver = ProviderDriverKind.make("codex");
    const id = ProviderThreadId.make("provider:thread");
    const { thread } = idleThreadProjection({
      ...liveThreadShell(threadId),
      providerInstanceId,
      activeProviderThreadId: id,
    });
    const runId = RunId.make("run:mcp-test");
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
      nativeMetadata: null,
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
            rootNodeId: null,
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
    const taskId = "codemode-00000000-0000-0000-0000-000000000000";
    const request = (body: unknown, providerSessionId = "owner") =>
      handle(
        HttpServerRequest.fromWeb(
          new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify(body) }),
        ),
        { ...scope, thread: { threadId, providerSessionId, providerInstanceId } },
      );
    const post = (body: unknown, owner?: string) =>
      request(body, owner).pipe(Effect.map((response) => response.status));
    const running = { taskId, status: "running", timeoutMs: 250 };
    const success = { taskId, status: "succeeded", text: "hello" };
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
    yield* sink.write({
      events: [{ ...update, id: EventId.make("idle"), payload: { ...provider, status: "idle" } }],
    });
    const pending = projections
      .getThreadRecords(threadId, ["providerThreads"])
      .pipe(Effect.map((records) => records.providerThreads[0]?.pendingBackgroundTasks));
    expect(yield* pending).toMatchObject([{ taskId, runId, awaited: true }]);
    expect(yield* post(success)).toBe(204);
    expect(yield* post(success)).toBe(404);
    expect(messages).toMatchObject([
      {
        threadId,
        type: "message.dispatch",
        text: `Codemode ${taskId} completed:\nhello`,
        notification: { sourceRunId: runId, outcome: "completed" },
        dispatchMode: { type: "queue_after_active" },
      },
    ]);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(codemodeTasks.pendingForSession(ProviderSessionId.make("session-test"))).toBe(false);
    expect(yield* pending).toEqual([]);
    expect((yield* Effect.scoped(request(running))).status).toBe(200);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(yield* pending).toEqual([]);
    pausePublication = true;
    const registering = yield* Effect.forkScoped(Effect.scoped(request(running)));
    yield* Deferred.await(published);
    expect(yield* pending).toHaveLength(1);
    yield* Fiber.interrupt(registering);
    expect(codemodeTasks.pending(threadId)).toBe(false);
    expect(yield* pending).toEqual([]);
    expect(messages).toHaveLength(1);
    const deadline = yield* request({ ...running, taskId: taskId.slice(0, -1) + "1" });
    if (deadline.body._tag !== "Stream")
      return yield* Effect.die("missing delivery deadline stream");
    const expiring = yield* Effect.forkScoped(
      Stream.runDrain(deadline.body.stream.pipe(Stream.orDie)),
    );
    yield* TestClock.adjust(60251);
    yield* Fiber.join(expiring);
    expect(messages[1]).toMatchObject({ notification: { sourceRunId: runId, outcome: "failed" } });
    expect(codemodeTasks.pending(threadId)).toBe(false);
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
    expect(yield* post(running)).toBe(200);
    yield* sink.write({
      events: [
        { ...update, id: EventId.make("closed"), payload: { ...provider, status: "closed" } },
      ],
    });
    expect(codemodeTasks.pending(threadId)).toBe(false);
    yield* sink.write({ events: [{ ...update, id: EventId.make("reopened") }] });
    expect(yield* post({ ...running, timeoutMs: 2147483648 })).toBe(400);
    expect(yield* post({ ...running, timeoutMs: 2147483647 })).toBe(200);
    expect(yield* post(success)).toBe(204);
    for (const attempts of [0, 3]) {
      const before = messages.length;
      const disconnected = yield* request(running);
      if (disconnected.body._tag !== "Stream") return yield* Effect.die("missing task lease");
      failures = attempts;
      for (let i = 0; i < attempts; i++) expect(yield* post(success)).toBe(503);
      expect(codemodeTasks.pending(threadId)).toBe(true);
      yield* Stream.runHead(disconnected.body.stream.pipe(Stream.orDie));
      expect(codemodeTasks.pending(threadId)).toBe(false);
      expect(messages[before]).toMatchObject({
        notification: { sourceRunId: runId, outcome: "failed" },
      });
      expect(yield* pending).toEqual([]);
      yield* TestClock.adjust(60251);
      expect(messages).toHaveLength(before + 1);
    }
    expect(yield* post(running)).toBe(200);
    codemodeTasks.stop(threadId, "another-session");
    expect(codemodeTasks.pending(threadId)).toBe(true);
    codemodeTasks.stop(threadId, "owner");
    expect(codemodeTasks.pending(threadId)).toBe(false);
    const messagesBeforeStop = messages.length;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stopped = { ...running, taskId: taskId.slice(0, -1) + "2" };
        const lease = yield* request(stopped);
        const nodeId = NodeId.make("node:test");
        yield* sink.write({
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
        expect(codemodeTasks.pending(threadId)).toBe(false);
        expect(lease.status).toBe(200);
        if (lease.body._tag !== "Stream") return yield* Effect.die("missing cancellation stream");
        yield* Stream.runDrain(lease.body.stream.pipe(Stream.orDie));
        expect(yield* post({ ...success, taskId: stopped.taskId })).toBe(404);
      }),
    );
    yield* TestClock.adjust(60251);
    expect(messages).toHaveLength(messagesBeforeStop);
    expect(yield* pending).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(stores)),
);
