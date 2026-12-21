import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Ref from "effect/Ref";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../../testkit/CapturingCodexAdapter.ts";
import { layerWithRegistry } from "../../../testkit/ProviderReplayHarness.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { layerSingle } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { layerMemory } from "../../persistence/Sqlite.ts";
import { Scheduler } from "../../scheduling/Scheduler.ts";
import { makeAutomationSnooze } from "../automationSnooze.ts";
import { ForkHooks } from "../ForkHooks.ts";

it.live(
  "snoozes a visited automation thread, tracks its first deadline and preserves manual choices",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      let tick: Effect.Effect<void> = Effect.die("scheduler not registered");
      const register = yield* makeAutomationSnooze.pipe(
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
      const startAutomationSnooze: typeof register = (...args) => {
        restart = Effect.suspend(() => register(...args));
        return restart;
      };
      const hooks = yield* ForkHooks;
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const adapter = makeCapturingCodexAdapter(turns, { response: "Done", modelSelection });
      const runtime = layerWithRegistry({ name: "automation-snooze" }, layerSingle(adapter), {
        databaseLayer: Layer.succeed(SqlClient, sql),
      }).pipe(Layer.provide(Layer.succeed(ForkHooks, { ...hooks, startAutomationSnooze })));
      yield* Effect.gen(function* () {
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
        const insert = (id: string, due: string) =>
          sql`INSERT INTO scheduled_tasks(
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_status,
            run_count, thread_mode
          ) VALUES (
            ${id}, 'Weekly', 'Review', 1, '{}', ${projectId}, ${threadId},
            '{}', '{}', 'full-access', 'default', 'user', 'web',
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, ${due}, 'succeeded', 1, 'fresh_session'
          )`;
        yield* insert("later", second);
        yield* insert("first", first);
        const check = Effect.gen(function* () {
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
        yield* run("initial");
        assert.isNull(yield* check);
        yield* visit("read");
        assert.equal(yield* check, first);
        assert.equal(yield* check, first);
        const [count] = yield* sql<{
          total: number;
        }>`SELECT COUNT(*) AS total FROM orchestration_events WHERE event_type='thread.snoozed'`;
        assert.equal(count?.total, 1);
        yield* run("early");
        assert.isNull(yield* check);
        yield* visit("read-early");
        assert.equal(yield* check, first);
        yield* sql`DELETE FROM scheduled_tasks WHERE task_id='first'`;
        assert.equal(yield* check, second);
        yield* sql`UPDATE scheduled_tasks SET enabled=0`;
        yield* restart;
        assert.isNull(yield* check);
        yield* sql`UPDATE scheduled_tasks SET enabled=1`;
        assert.equal(yield* check, second);
        yield* sql`UPDATE scheduled_tasks SET last_run_status='running'`;
        assert.isNull(yield* check);
        yield* sql`UPDATE scheduled_tasks SET last_run_status='succeeded'`;
        assert.equal(yield* check, second);
        yield* engine.dispatch({
          type: "thread.unsnooze",
          reason: "user",
          threadId,
          commandId: CommandId.make("wake"),
        });
        assert.isNull(yield* check);
        yield* engine.dispatch({
          type: "thread.snooze",
          threadId,
          commandId: CommandId.make("manual"),
          snoozedUntil: first,
        });
        yield* run("manual-sleep");
        assert.equal(yield* check, first);
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(Layer.merge(layerMemory, ForkHooks.noop))),
);
