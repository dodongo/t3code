import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type { ThreadActivity } from "../device/DeviceClient.ts";
import { run } from "./DeviceThreadActivity.ts";

const holder = ThreadId.make("holder");
const bystander = ThreadId.make("bystander");

const shell = (threadId: ThreadId, activeRunId: string | null) =>
  ({
    id: threadId,
    title: `Thread ${threadId}`,
    activeRunId,
    deletedAt: null,
    pendingBackgroundTasks: [],
  }) as unknown as OrchestrationV2ThreadShell;

const event = (type: OrchestrationV2DomainEvent["type"], threadId: ThreadId) =>
  ({ type, threadId }) as unknown as OrchestrationV2DomainEvent;
const runUpdated = (threadId: ThreadId) => event("run.updated", threadId);

const harness = Effect.gen(function* () {
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const states = yield* Queue.unbounded<{
    readonly sessions: ReadonlyArray<{ threadId: ThreadId }>;
  }>();
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell | null>();
  const reads: Array<ThreadId> = [];
  const reports: Array<ReadonlyArray<ThreadActivity>> = [];
  yield* run(
    { streamDomainEvents: Stream.fromQueue(events) },
    {
      getThreadShell: (threadId) =>
        Effect.sync(() => {
          reads.push(threadId);
          return shells.get(threadId) ?? null;
        }),
    },
    {
      stateStream: Stream.fromQueue(states) as never,
      threadActivity: (threads) => Effect.sync(() => void reports.push(threads)),
    },
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
    discard: true,
  });
  return { events, states, shells, reads, reports, settle };
});

it.effect("reports a session holder's activity and each later change once", () =>
  Effect.gen(function* () {
    const { events, states, shells, reads, reports, settle } = yield* harness;
    shells.set(holder, shell(holder, "run-1"));
    shells.set(bystander, shell(bystander, "run-2"));

    yield* Queue.offer(events, runUpdated(holder));
    yield* settle;
    assert.deepStrictEqual(reads, []);

    yield* Queue.offer(states, { sessions: [{ threadId: holder }] });
    yield* settle;
    assert.deepStrictEqual(reports, [[{ threadId: holder, holder: { title: "Thread holder" } }]]);

    yield* Queue.offer(events, runUpdated(holder));
    yield* Queue.offer(events, runUpdated(bystander));
    yield* settle;
    assert.strictEqual(reports.length, 1);
    assert.deepStrictEqual(reads, [holder, holder]);

    shells.set(holder, shell(holder, null));
    yield* Queue.offer(events, runUpdated(holder));
    yield* settle;
    assert.deepStrictEqual(reports[1], [{ threadId: holder, holder: null }]);
  }),
);

it.effect.each(["provider-thread.updated", "thread.pull-request-synced"] as const)(
  "rereads a holder when %s starts or ends work its completion waits on",
  (type) =>
    Effect.gen(function* () {
      const { events, states, shells, reports, settle } = yield* harness;
      shells.set(holder, shell(holder, null));
      yield* Queue.offer(states, { sessions: [{ threadId: holder }] });
      yield* settle;
      shells.set(holder, {
        ...shell(holder, null),
        pendingBackgroundTasks: [{ kind: "subagent", status: "running" }],
      } as never);
      yield* Queue.offer(events, event(type, holder));
      yield* settle;
      shells.set(holder, shell(holder, null));
      yield* Queue.offer(events, event(type, holder));
      yield* settle;
      assert.deepStrictEqual(reports, [
        [{ threadId: holder, holder: null }],
        [{ threadId: holder, holder: { title: "Thread holder" } }],
        [{ threadId: holder, holder: null }],
      ]);
    }),
);

it.effect(
  "stops reading a thread once it holds no session and reports it again when it reopens",
  () =>
    Effect.gen(function* () {
      const { events, states, shells, reads, reports, settle } = yield* harness;
      shells.set(holder, shell(holder, "run-1"));
      yield* Queue.offer(states, { sessions: [{ threadId: holder }] });
      yield* settle;
      yield* Queue.offer(states, { sessions: [] });
      yield* settle;
      yield* Queue.offer(events, runUpdated(holder));
      yield* settle;
      assert.deepStrictEqual(reads, [holder]);

      yield* Queue.offer(states, { sessions: [{ threadId: holder }] });
      yield* settle;
      assert.deepStrictEqual(reads, [holder, holder]);
      assert.deepStrictEqual(reports, [
        [{ threadId: holder, holder: { title: "Thread holder" } }],
        [{ threadId: holder, holder: { title: "Thread holder" } }],
      ]);
    }),
);

it.effect("reports nothing for a holder whose session closes while its reread is in flight", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const states = yield* Queue.unbounded<{
      readonly sessions: ReadonlyArray<{ threadId: ThreadId }>;
    }>();
    const gate = yield* Deferred.make<void>();
    const reads: Array<ThreadId> = [];
    const reports: Array<ReadonlyArray<ThreadActivity>> = [];
    yield* run(
      { streamDomainEvents: Stream.fromQueue(events) },
      {
        getThreadShell: (threadId) =>
          Effect.gen(function* () {
            reads.push(threadId);
            if (reads.length > 1) yield* Deferred.await(gate);
            return shell(threadId, reads.length > 1 ? null : "run-1");
          }),
      },
      {
        stateStream: Stream.fromQueue(states) as never,
        threadActivity: (threads) => Effect.sync(() => void reports.push(threads)),
      },
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
      discard: true,
    });
    yield* Queue.offer(states, { sessions: [{ threadId: holder }] });
    yield* settle;
    yield* Queue.offer(events, runUpdated(holder));
    yield* settle;
    assert.deepStrictEqual(reads, [holder, holder]);
    yield* Queue.offer(states, { sessions: [] });
    yield* settle;
    yield* Deferred.succeed(gate, undefined);
    yield* settle;
    assert.deepStrictEqual(reports, [[{ threadId: holder, holder: { title: "Thread holder" } }]]);
  }),
);

it.effect("reports a deleted or missing holder as idle", () =>
  Effect.gen(function* () {
    const { states, shells, reports, settle } = yield* harness;
    shells.set(holder, { ...shell(holder, "run-1"), deletedAt: "now" } as never);
    yield* Queue.offer(states, { sessions: [{ threadId: holder }, { threadId: bystander }] });
    yield* settle;
    assert.deepStrictEqual(reports, [
      [
        { threadId: holder, holder: null },
        { threadId: bystander, holder: null },
      ],
    ]);
  }),
);
