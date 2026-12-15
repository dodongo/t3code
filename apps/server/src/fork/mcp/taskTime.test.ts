import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { SqlClient } from "effect/sql/SqlClient";

import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { HandlersLayer } from "../../mcp/McpToolAccess.ts";
import { liveThreadShell, liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { DelegatedTaskDeadlines } from "../DelegatedTaskDeadlines.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { handlers, toolkit } from "./taskTime.ts";

const parentId = ThreadId.make("parent");
const childId = ThreadId.make("child");
const instanceId = ProviderInstanceId.make("codex");
const task = (id: string, status: OrchestrationV2Subagent["status"]): OrchestrationV2Subagent => ({
  id: NodeId.make(id),
  threadId: parentId,
  runId: RunId.make("parent-run"),
  parentNodeId: NodeId.make("parent-root"),
  childThreadId: childId,
  origin: "app_owned",
  createdBy: "agent",
  driver: "codex" as OrchestrationV2Subagent["driver"],
  providerInstanceId: instanceId,
  providerThreadId: null,
  nativeTaskRef: null,
  prompt: "Work",
  title: null,
  model: null,
  status,
  result: null,
  startedAt: DateTime.makeUnsafe(0),
  completedAt: null,
  updatedAt: DateTime.makeUnsafe(0),
});
const subagents = [task("running", "running"), task("done", "completed")];
const invocation = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "session",
  thread: { threadId: parentId, providerSessionId: "session", providerInstanceId: instanceId },
  client: undefined,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
};

const filteredSubagents = (
  records: readonly OrchestrationV2Subagent[],
  filter?: {
    readonly subagentIds?: readonly string[];
    readonly subagentChildThreadIds?: readonly string[];
  },
) => ({
  subagents: records.filter(
    (record) =>
      filter?.subagentIds?.includes(record.id) === true ||
      (record.childThreadId !== null &&
        filter?.subagentChildThreadIds?.includes(record.childThreadId) === true),
  ),
});

const layer = ({
  records = subagents,
  limit = true,
  profiled = true,
}: {
  records?: readonly OrchestrationV2Subagent[];
  limit?: boolean;
  profiled?: boolean;
} = {}) =>
  Layer.mergeAll(
    HandlersLayer.layer(handlers),
    liveThreadsLayer,
    DelegatedTaskDeadlines.layer.pipe(Layer.provide(Sqlite.layerMemory)),
    ServerSettings.layerTest({
      delegation: {
        profiles: {
          worker: {
            model: "openai:worker",
            checkout: "shared",
            deniedSkills: [],
            ...(limit ? { timeLimitMinutes: 15 } : {}),
          },
        },
      },
    }),
    Layer.mock(ForkReadModel)({
      latestHumanMessageAt: () => Effect.succeed(null),
      latestParentThreadSendAt: () => Effect.succeed(null),
    }),
    Layer.mock(ProjectionStoreV2)({
      getThreadRecords: (_threadId, _fields, filter) =>
        Effect.succeed(filteredSubagents(records, filter) as never),
      getThread: (id) =>
        Effect.succeed({
          ...liveThreadShell(id),
          ...(profiled ? { delegationProfile: "worker" } : {}),
          lineage: { parentThreadId: id === childId ? parentId : null },
        } as unknown as OrchestrationV2AppThread),
    }),
    Layer.succeed(McpInvocationContext, invocation),
  );

it("task time toolkit exposes read and deadline tools", () => {
  assert.deepEqual(Object.keys(toolkit.tools), ["t3_task_time", "task_set_deadline"]);
});

const readTime = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    const [result] = yield* tools
      .handle("t3_task_time", {})
      .pipe(Effect.flatMap(Stream.runCollect));
    return result?.result;
  }).pipe(
    Effect.provideService(McpInvocationContext, {
      ...invocation,
      thread: { ...invocation.thread, threadId },
    }),
  );

const setDeadline = (
  id: string,
  remainingSeconds: number,
  caller: McpInvocationContext["Service"] = invocation,
) =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    const [result] = yield* tools
      .handle("task_set_deadline", { taskId: NodeId.make(id), remainingSeconds })
      .pipe(Effect.flatMap(Stream.runCollect));
    return result?.result;
  }).pipe(Effect.provideService(McpInvocationContext, caller));

it.effect("task_set_deadline shortens and extends just the requested task", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("12 seconds");
    assert.deepEqual(yield* setDeadline("running", 18), {
      taskId: NodeId.make("running"),
      deadlineAt: "1970-01-01T00:00:30.000Z",
    });
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 12, limitSeconds: 30 },
    });
    yield* TestClock.adjust("3 seconds");
    assert.deepEqual(yield* setDeadline("running", 1_200), {
      taskId: NodeId.make("running"),
      deadlineAt: "1970-01-01T00:20:15.000Z",
    });
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 15, limitSeconds: 1_215 },
    });
    assert.isNull(yield* (yield* DelegatedTaskDeadlines).get(NodeId.make("done")));
  }).pipe(Effect.provide(layer())),
);

it.effect.each([
  "settled",
  "sibling",
  "native",
  "remote",
  "unprofiled",
  "no scope",
  "no capability",
] as const)("task_set_deadline refuses %s before changing the clock", (scenario) =>
  Effect.gen(function* () {
    const result = yield* setDeadline(scenario === "settled" ? "done" : "running", 5, {
      ...invocation,
      thread:
        scenario === "no scope"
          ? undefined
          : { ...invocation.thread, threadId: scenario === "sibling" ? childId : parentId },
      capabilities: scenario === "no capability" ? new Set() : invocation.capabilities,
    });
    assert.propertyVal(
      result,
      "code",
      scenario === "no scope"
        ? "thread_credential_required"
        : scenario === "no capability"
          ? "capability_denied"
          : "task_not_found",
    );
    const deadlines = yield* DelegatedTaskDeadlines;
    assert.isNull(yield* deadlines.get(NodeId.make("running")));
    assert.isNull(yield* deadlines.get(NodeId.make("done")));
  }).pipe(
    Effect.provide(
      layer({
        profiled: scenario !== "unprofiled",
        records:
          scenario === "native"
            ? [{ ...task("running", "running"), origin: "provider_native" }]
            : scenario === "remote"
              ? [{ ...task("running", "running"), childThreadId: null }]
              : subagents,
      }),
    ),
  ),
);

it.effect("t3_task_time reads elapsed seconds and the default limit", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("355550 millis");
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 340, limitSeconds: 900 },
    });
    yield* TestClock.adjust("550 millis");
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 341, limitSeconds: 900 },
    });
  }).pipe(
    Effect.provide(
      layer({
        records: [{ ...task("running", "running"), startedAt: DateTime.makeUnsafe(15_000) }],
      }),
    ),
  ),
);

it.effect("t3_task_time answers a caller whose turn already ended", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("12 seconds");
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 12, limitSeconds: 900 },
    });
  }).pipe(
    Effect.provide(
      Layer.merge(
        layer(),
        Layer.mock(ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed({
              ...liveThreadShell(threadId, { activeRunId: null }),
              status: "idle",
            }),
        }),
      ),
    ),
  ),
);

it.effect.each(["running", "waiting", "pending"] as const)(
  "t3_task_time reads an unlimited %s task",
  (status) =>
    Effect.gen(function* () {
      yield* TestClock.adjust("12 seconds");
      assert.deepEqual(yield* readTime(childId), {
        task: { elapsedSeconds: 12, limitSeconds: null },
      });
    }).pipe(Effect.provide(layer({ limit: false, records: [task("unlimited", status)] }))),
);

it.effect("t3_task_time uses the latest human message on a main thread", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStoreV2;
    const epoch = DateTime.makeUnsafe(0);
    yield* store.apply({
      type: "thread.created",
      id: EventId.make("main-created"),
      threadId: parentId,
      occurredAt: epoch,
      payload: {
        id: parentId,
        projectId: ProjectId.make("project"),
        title: "Main thread",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "test-model" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, rootThreadId: parentId, relationshipToParent: null },
        forkedFrom: null,
        createdAt: epoch,
        updatedAt: epoch,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const read = readTime(parentId).pipe(
      Effect.provideService(ForkReadModel, yield* ForkReadModel),
      Effect.provideService(ProjectionStoreV2, store),
      Effect.provide(layer()),
    );
    assert.deepEqual(yield* read, { task: null });
    for (const [seconds, role, createdBy] of [
      [1, "user", "user"],
      [4, "user", "user"],
      [5, "user", "agent"],
      [7, "system", "user"],
    ] as const) {
      const at = DateTime.makeUnsafe(seconds * 1_000);
      yield* store.apply({
        type: "message.updated",
        id: EventId.make(`message:${seconds}`),
        threadId: parentId,
        occurredAt: at,
        payload: {
          id: MessageId.make(`message:${seconds}`),
          threadId: parentId,
          runId: null,
          nodeId: null,
          role,
          createdBy,
          creationSource: "web",
          text: `Message ${seconds}`,
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      });
    }
    const sql = yield* SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_messages
      SET payload_json = json_remove(payload_json, '$.createdBy')
      WHERE message_id = 'message:4'`;
    yield* TestClock.adjust("10 seconds");
    assert.deepEqual(yield* read, { task: { elapsedSeconds: 6, limitSeconds: null } });
  }).pipe(
    Effect.provide(
      Layer.merge(ProjectionStore.layer, ForkReadModel.layer).pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(Sqlite.layerMemory),
      ),
    ),
  ),
);

it.effect.each(["top-level", "completed", "cancelled", "not-started"] as const)(
  "t3_task_time returns null for %s threads or tasks",
  (scenario) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* readTime(scenario === "top-level" ? parentId : childId), {
        task: null,
      });
    }).pipe(
      Effect.provide(
        layer({
          records:
            scenario === "completed" || scenario === "cancelled"
              ? [task("finished", scenario)]
              : scenario === "not-started"
                ? [{ ...task("pending", "pending"), startedAt: null }]
                : subagents,
        }),
      ),
    ),
);
