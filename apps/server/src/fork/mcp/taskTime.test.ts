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
  type OrchestrationV2ServerCommand,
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
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DelegatedTaskTime from "../delegatedTaskTime.ts";
import { ForkReadModel } from "../ReadModel.ts";
import { start } from "../DelegatedTaskTimeLimitReactor.ts";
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
  dispatched = [],
  limit = true,
}: {
  records?: readonly OrchestrationV2Subagent[];
  dispatched?: OrchestrationV2ServerCommand[];
  limit?: boolean;
} = {}) =>
  Layer.mergeAll(
    HandlersLayer.layer(handlers),
    liveThreadsLayer,
    DelegatedTaskTime.layerMemory,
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
    Layer.mock(ForkReadModel)({ latestHumanMessageAt: () => Effect.succeed(null) }),
    Layer.mock(ProjectionStoreV2)({
      getThreadRecords: (_threadId, _fields, filter) =>
        Effect.succeed(filteredSubagents(records, filter) as never),
      getThread: (id) =>
        Effect.succeed({
          id,
          delegationProfile: "worker",
          lineage: { parentThreadId: id === childId ? parentId : null },
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2AppThread),
      getRunningTurnContext: () => Effect.succeed({} as never),
    }),
    Layer.mock(OrchestratorV2)({
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: 1, storedEvents: [] };
        }),
    }),
    Layer.mock(ProviderSessionManagerV2)({ get: () => Effect.succeedNone }),
    Layer.succeed(McpInvocationContext, invocation),
  );

const addTime = (taskId: string, minutes: number) =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    const [result] = yield* tools
      .handle("t3_task_add_time", { taskId: NodeId.make(taskId), minutes })
      .pipe(Effect.flatMap(Stream.runCollect));
    return result?.result;
  });

it.effect("t3_task_add_time adds up minutes on a running task and refuses a finished one", () => {
  const dispatched: OrchestrationV2ServerCommand[] = [];
  return Effect.gen(function* () {
    assert.deepInclude(yield* addTime("running", 10), {
      taskId: NodeId.make("running"),
      timeLimitMinutes: 25,
      childNotified: false,
    });
    assert.deepInclude(yield* addTime("running", 5), { timeLimitMinutes: 30 });
    assert.equal(
      yield* (yield* DelegatedTaskTime.DelegatedTaskTime).addedMinutes(NodeId.make("running")),
      15,
    );
    assert.include(JSON.stringify(yield* addTime("done", 5)), "t3_thread_send");
    yield* TestClock.adjust("30 minutes");
    assert.include(JSON.stringify(yield* addTime("running", 5)), "already ran out of time");
    assert.include(JSON.stringify(yield* addTime("other", 5)), "is not a delegated task");
    assert.isEmpty(dispatched);
  }).pipe(Effect.provide(layer({ dispatched })));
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

it.effect("t3_task_time reads elapsed seconds and includes time added by the parent", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("355550 millis");
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 340, limitSeconds: 900 },
    });
    assert.deepInclude(yield* addTime("running", 5), { timeLimitMinutes: 20 });
    yield* TestClock.adjust("550 millis");
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 341, limitSeconds: 1200 },
    });
  }).pipe(
    Effect.provide(
      layer({
        records: [{ ...task("running", "running"), startedAt: DateTime.makeUnsafe(15_000) }],
      }),
    ),
  ),
);

it.effect("t3_task_time answers a caller whose turn already ended, unlike t3_task_add_time", () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("12 seconds");
    assert.deepEqual(yield* readTime(childId), {
      task: { elapsedSeconds: 12, limitSeconds: 900 },
    });
    assert.include(JSON.stringify(yield* addTime("running", 5)), "no longer owns an active");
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

it.effect("adding time to one task does not wait on another task's stop decision", () =>
  Effect.gen(function* () {
    const taskTime = yield* DelegatedTaskTime.DelegatedTaskTime;
    yield* taskTime
      .withDeadlineDecision(NodeId.make("stopping"), Effect.never)
      .pipe(Effect.forkChild({ startImmediately: true }));
    assert.equal(yield* taskTime.addMinutes(NodeId.make("extended"), 5, 60_000), 5);
  }).pipe(Effect.provide(DelegatedTaskTime.layerMemory)),
);

it.effect("a time-limit stop rechecks added time under the deadline lock", () =>
  Effect.gen(function* () {
    let reads = 0;
    const commands: OrchestrationV2ServerCommand[] = [];
    const child = {
      id: childId,
      delegationProfile: "worker",
      lineage: { parentThreadId: parentId },
      archivedAt: null,
      deletedAt: null,
    } as unknown as OrchestrationV2AppThread;
    const running = {
      run: { id: RunId.make("child-run"), delegatedTaskId: NodeId.make("running") },
    };
    yield* TestClock.adjust("61 seconds");
    yield* start().pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(DelegatedTaskTime.DelegatedTaskTime)({
            addedMinutes: () => Effect.sync(() => (reads++ === 0 ? 0 : 1)),
            changes: Stream.never,
            withDeadlineDecision: (_taskId, decide) => decide,
          }),
          ServerSettings.layerTest({
            delegation: {
              profiles: {
                worker: {
                  model: "openai:worker",
                  checkout: "shared",
                  deniedSkills: [],
                  timeLimitMinutes: 1,
                },
              },
            },
          }),
          Layer.mock(ProjectionStoreV2)({
            listActiveSubagentThreadIds: () => Effect.succeed([childId]),
            getThread: () => Effect.succeed(child),
            getThreadRecords: (_threadId, _fields, filter) =>
              Effect.succeed(filteredSubagents(subagents, filter) as never),
            getRunningTurnContext: () => Effect.succeed(running as never),
          }),
          Layer.mock(OrchestratorV2)({
            streamDomainEvents: Stream.never,
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: 1, storedEvents: [] };
              }),
          }),
          Layer.mock(ProviderSessionManagerV2)({ get: () => Effect.succeedNone }),
        ),
      ),
    );
    yield* TestClock.adjust("58 seconds");
    assert.isEmpty(commands);
    yield* TestClock.adjust("1 second");
    assert.deepEqual(
      commands.map(({ type }) => type),
      ["run.interrupt"],
    );
  }),
);
