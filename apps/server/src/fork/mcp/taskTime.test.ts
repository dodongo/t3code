import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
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
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { HandlersLayer } from "../../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as DelegatedTaskTime from "../delegatedTaskTime.ts";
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
const dispatched: OrchestrationV2ServerCommand[] = [];

const layer = Layer.mergeAll(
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
          timeLimitMinutes: 15,
        },
      },
    },
  }),
  Layer.mock(ProjectionStoreV2)({
    getThreadRecords: () => Effect.succeed({ subagents } as never),
    getThread: () =>
      Effect.succeed({
        id: childId,
        delegationProfile: "worker",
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
  Layer.mock(ProviderSessionManagerV2)({ get: () => Effect.succeed(Option.none()) }),
  Layer.succeed(McpInvocationContext, {
    environmentId: EnvironmentId.make("environment"),
    requestNamespace: "session",
    thread: { threadId: parentId, providerSessionId: "session", providerInstanceId: instanceId },
    client: undefined,
    capabilities: new Set(["orchestration"] as const),
    issuedAt: 1,
  }),
);

const addTime = (taskId: string, minutes: number) =>
  Effect.gen(function* () {
    const tools = yield* toolkit;
    const [result] = yield* tools
      .handle("t3_task_add_time", { taskId: NodeId.make(taskId), minutes })
      .pipe(Effect.flatMap(Stream.runCollect));
    return result?.result;
  });

it.effect("t3_task_add_time adds up minutes on a running task and refuses a finished one", () =>
  Effect.gen(function* () {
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
  }).pipe(Effect.provide(layer)),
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
              timeLimit: { reminders: [] },
            },
          }),
          Layer.mock(ProjectionStoreV2)({
            listActiveSubagentThreadIds: () => Effect.succeed([childId]),
            getThread: () => Effect.succeed(child),
            getThreadRecords: () => Effect.succeed({ subagents } as never),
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
          Layer.mock(ProviderSessionManagerV2)({ get: () => Effect.succeed(Option.none()) }),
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
