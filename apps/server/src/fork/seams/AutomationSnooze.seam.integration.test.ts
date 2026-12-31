import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../../testkit/CapturingCodexAdapter.ts";
import { layerNoRepositoryGit } from "../../../testkit/NoRepositoryGit.ts";
import { emptyWorkspace, layerWithRegistry } from "../../../testkit/ProviderReplayHarness.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { layerSingle } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { Scheduler } from "../../scheduling/Scheduler.ts";
import { makeAutomationSnooze } from "../automationSnooze.ts";
import { ForkHooks } from "../ForkHooks.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";

const automationThread = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  let tick: Effect.Effect<void> = Effect.die("scheduler not registered");
  const { start: register, schedulesChanged } = yield* makeAutomationSnooze.pipe(
    Effect.provideService(
      Scheduler,
      Scheduler.of({
        register: (_name, run) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<Effect.Services<typeof run>>();
            tick = run.pipe(Effect.provideContext(context), Effect.orDie);
          }),
      }),
    ),
  );
  let restart: ReturnType<typeof register> = Effect.die("scheduler not started");
  const probe = { locks: 0, reads: 0, beforeLock: Effect.void };
  const start: typeof register = (events, projections, dispatchChecked) => {
    restart = Effect.suspend(() =>
      register(
        events,
        {
          ...projections,
          getThreadShell: (id) => {
            probe.reads++;
            return projections.getThreadShell(id);
          },
        },
        (id, check) => {
          probe.locks++;
          return Effect.andThen(probe.beforeLock, dispatchChecked(id, check));
        },
      ),
    );
    return restart;
  };
  const hooks = yield* ForkHooks;
  const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const adapter = makeCapturingCodexAdapter(turns, { response: "Done", modelSelection });
  const runtime = layerWithRegistry({ name: "automation-snooze" }, layerSingle(adapter), {
    databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
    workspace: yield* emptyWorkspace,
    vcsProcessLayer: layerNoRepositoryGit,
  }).pipe(
    Layer.provide(
      Layer.succeed(ForkHooks, { ...hooks, automationSnooze: { start, schedulesChanged } }),
    ),
  );
  return yield* Effect.gen(function* () {
    const engine = yield* OrchestratorV2;
    const threadId = ThreadId.make("thread:automation-snooze");
    const projectId = ProjectId.make("project:automation-snooze");
    yield* engine.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId,
      createdBy: "user",
      creationSource: "web",
      title: "Weekly",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    const now = yield* DateTime.now;
    const first = DateTime.formatIso(DateTime.add(now, { days: 1 }));
    const second = DateTime.formatIso(DateTime.add(now, { days: 2 }));
    const insert = (id: string, due: string, mode: "continue" | "fresh_session") =>
      sql`INSERT INTO scheduled_tasks(
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_status,
            run_count, thread_mode
          ) VALUES (
            ${id}, 'Weekly', 'Review', 1, '{}', ${projectId}, ${threadId},
            '{}', '{}', 'full-access', 'default', 'user', 'web',
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, ${due}, 'succeeded', 1, ${mode}
          )`;
    yield* insert("later", second, "fresh_session");
    yield* insert("first", first, "continue");
    const tickAndReadDeadline = Effect.gen(function* () {
      yield* tick;
      const { thread } = yield* engine.getThreadProjection(threadId);
      return thread.snoozedUntil ? DateTime.formatIso(thread.snoozedUntil) : null;
    });
    const run = Effect.fnUntraced(function* (id: string) {
      const messageId = MessageId.make(id);
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(id),
        threadId,
        messageId,
        scheduledTaskId: ScheduledTaskId.make("later"),
        createdBy: "user",
        creationSource: "web",
        text: "Review",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* engine.streamDomainEventsFrom(0).pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.status === "completed" &&
            event.payload.userMessageId === messageId,
        ),
        Stream.runHead,
      );
    });
    const visit = Effect.fnUntraced(function* (id: string) {
      yield* engine.dispatch({
        type: "thread.visit",
        threadId,
        commandId: CommandId.make(id),
        visitedAt: DateTime.formatIso(yield* DateTime.now),
      });
    });
    return {
      engine,
      first,
      probe,
      restart: Effect.suspend(() => restart),
      run,
      schedulesChanged,
      second,
      sql,
      threadId,
      tickAndReadDeadline,
      visit,
    };
  }).pipe(Effect.provide(yield* Layer.build(runtime)));
});

const layerTest = Layer.merge(Sqlite.layerMemory, ForkHooks.noop);

it.live("snoozes a visited automation thread and tracks its first deadline", () =>
  Effect.gen(function* () {
    const { first, probe, run, schedulesChanged, second, sql, tickAndReadDeadline, visit } =
      yield* automationThread;
    yield* run("initial");
    assert.isNull(yield* tickAndReadDeadline);
    yield* visit("read");
    assert.equal(yield* tickAndReadDeadline, first);
    probe.locks = 0;
    assert.equal(yield* tickAndReadDeadline, first);
    assert.equal(probe.locks, 0);
    const [count] = yield* sql<{
      total: number;
    }>`SELECT COUNT(*) AS total FROM orchestration_events WHERE event_type='thread.snoozed'`;
    assert.equal(count?.total, 1);
    yield* run("early");
    assert.isNull(yield* tickAndReadDeadline);
    yield* visit("read-early");
    assert.equal(yield* tickAndReadDeadline, first);
    yield* sql`DELETE FROM scheduled_tasks WHERE task_id='first'`;
    yield* schedulesChanged;
    assert.equal(yield* tickAndReadDeadline, second);
  }).pipe(Effect.provide(layerTest)),
);

it.live("clears an automation thread's deadline while its schedules are disabled or running", () =>
  Effect.gen(function* () {
    const { probe, restart, run, schedulesChanged, second, sql, tickAndReadDeadline, visit } =
      yield* automationThread;
    yield* sql`DELETE FROM scheduled_tasks WHERE task_id='first'`;
    yield* run("initial");
    yield* visit("read");
    assert.equal(yield* tickAndReadDeadline, second);
    yield* sql`UPDATE scheduled_tasks SET enabled=0`;
    yield* restart;
    assert.isNull(yield* tickAndReadDeadline);
    probe.reads = 0;
    yield* restart;
    assert.isNull(yield* tickAndReadDeadline);
    assert.equal(probe.reads, 0);
    yield* sql`UPDATE scheduled_tasks SET enabled=1`;
    yield* schedulesChanged;
    probe.beforeLock = schedulesChanged;
    assert.isNull(yield* tickAndReadDeadline);
    probe.beforeLock = Effect.void;
    assert.equal(yield* tickAndReadDeadline, second);
    yield* sql`UPDATE scheduled_tasks SET last_run_status='running'`;
    yield* schedulesChanged;
    assert.isNull(yield* tickAndReadDeadline);
    yield* sql`UPDATE scheduled_tasks SET last_run_status='succeeded'`;
    yield* schedulesChanged;
    assert.equal(yield* tickAndReadDeadline, second);
  }).pipe(Effect.provide(layerTest)),
);

it.live("preserves a user's manual wake and snooze on an automation thread", () =>
  Effect.gen(function* () {
    const { engine, first, probe, run, threadId, tickAndReadDeadline, visit } =
      yield* automationThread;
    yield* run("initial");
    yield* visit("read");
    assert.equal(yield* tickAndReadDeadline, first);
    yield* engine.dispatch({
      type: "thread.unsnooze",
      reason: "user",
      threadId,
      commandId: CommandId.make("wake"),
    });
    assert.isNull(yield* tickAndReadDeadline);
    probe.locks = 0;
    probe.reads = 0;
    assert.isNull(yield* tickAndReadDeadline);
    assert.equal(probe.locks, 0);
    assert.equal(probe.reads, 0);
    yield* engine.dispatch({
      type: "thread.snooze",
      threadId,
      commandId: CommandId.make("manual"),
      snoozedUntil: first,
    });
    yield* run("manual-sleep");
    assert.equal(yield* tickAndReadDeadline, first);
    probe.reads = 0;
    probe.locks = 0;
    assert.equal(yield* tickAndReadDeadline, first);
    assert.equal(probe.locks, 0);
    assert.equal(probe.reads, 0);
  }).pipe(Effect.provide(layerTest)),
);
