import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowEngine from "../workflows/WorkflowEngine.ts";
import { wholeLists, Workflows } from "../workflows/Workflows.ts";
import { ForkHooks } from "./ForkHooks.ts";
import { makePromptWorkflows } from "./promptWorkflows.ts";

it.effect("Run now and the timer deliver through workflow steps without replaying the prompt", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const prompts = yield* makePromptWorkflows;
    const noop = yield* ForkHooks;
    const due = yield* Ref.make<Effect.Effect<void>>(Effect.die("No schedule registered"));
    const threadId = ThreadId.make("thread:scheduled");
    const attempts: string[] = [];
    const tasks = makeScheduledTaskServiceLayer(
      {
        sql,
        scheduler: {
          register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.flatMap(Effect.context<R>(), (context) =>
                  Ref.set(due, work.pipe(Effect.provideContext(context), Effect.orDie)),
                ),
        },
        decorateLaunch: (real) => ({
          ...real,
          launch: (input) => {
            attempts.push(input.commandId);
            return attempts.length === 1
              ? Effect.succeed(makeStubLaunchResult(threadId, input))
              : real.launch(input);
          },
        }),
      },
      Layer.succeed(ForkHooks, { ...noop, promptWorkflows: Effect.succeed(prompts) }),
    );
    const unexpected = () => Effect.die("Unexpected workflow agent");
    const reader = WorkflowEngine.layer([], prompts.storeLayer, prompts.name).pipe(
      Layer.provide(
        Layer.succeed(WorkflowAgents, {
          start: unexpected,
          result: unexpected,
          interrupt: unexpected,
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService;
      const workflows = yield* Workflows;
      const { task } = yield* service.upsert({
        title: "Triage",
        prompt: "Private prompt",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId: ProjectId.make("project:removed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
      });
      assert.equal((yield* service.runNow({ id: task.id })).threadId, threadId);
      const [first] = yield* workflows.list({ subject: threadId });
      assert.isDefined(first);
      assert.equal(first.workflow, "t3/automation");
      assert.equal(first.status, "completed");
      const { steps, run } = yield* workflows.get(first.runId);
      assert.deepEqual(run.result, { threadId, queued: false });
      assert.deepEqual(
        steps.map((s) => [s.name, s.status, s.attempts]),
        [["Deliver prompt", "completed", 1]],
      );
      yield* TestClock.adjust(60_000);
      yield* Effect.flatten(Ref.get(due));
      yield* service.subscribeList().pipe(
        Stream.filter(
          ({ tasks }) => tasks[0]?.runCount === 2 && tasks[0].lastRunStatus !== "running",
        ),
        Stream.runHead,
      );
      assert.equal((yield* service.list()).tasks[0]?.lastRunError, "Project not found.");
      const runs = yield* workflows.list();
      assert.deepEqual(
        runs.map((r) => r.status),
        ["stopped", "completed"],
      );
      assert.equal(attempts.length, 2);
      assert.notEqual(attempts[0], attempts[1]);
      const rows = yield* sql<{
        input_json: string;
      }>`SELECT input_json FROM workflow_runs ORDER BY started_at`;
      assert.deepEqual(
        rows.map((row) => JSON.parse(row.input_json)),
        ["manual", "scheduled"].map((trigger) => ({ taskId: task.id, trigger })),
      );
      const [second] = runs;
      assert.isDefined(second);
      const notPruned = sql`SELECT run_id FROM workflow_runs WHERE ended_at IS NOT NULL AND engine_pruned_at IS NULL`;
      assert.deepEqual(yield* notPruned, []);
      yield* sql`UPDATE workflow_runs SET status = 'running', ended_at = NULL, engine_pruned_at = NULL`;
      yield* sql`UPDATE workflow_steps SET status = 'running', ended_at = NULL
        WHERE run_id = ${second.runId}`;
      assert.equal((yield* workflows.get(first.runId)).run.retired, false);
      assert.equal((yield* Effect.flip(workflows.cancel(first.runId)))._tag, "WorkflowInputError");
      yield* workflows.sweep;
      yield* sql`INSERT INTO workflow_runs
        (run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at)
        SELECT 'legacy', workflow, version, engine_tag, 'user-key', title, 'paused', started_at, updated_at
        FROM workflow_runs WHERE run_id = ${first.runId}`;
      yield* prompts.recover;
      assert.deepEqual(yield* notPruned, []);
      const legacy = yield* workflows.get("legacy");
      assert.equal(legacy.run.status, "paused");
      assert.equal(legacy.run.retired, true);
      assert.equal((yield* workflows.get(first.runId)).steps[0]?.status, "completed");
      const interrupted = yield* workflows.get(second.runId);
      assert.equal(interrupted.run.status, "stopped");
      assert.equal(interrupted.steps[0]?.status, "failed");
      assert.equal(attempts.length, 2);
      const started = yield* Deferred.make<void>();
      const watching = yield* wholeLists(workflows.watch).pipe(
        Stream.tap(() => Deferred.succeed(started, undefined)),
        Stream.filter(({ runs }) => runs.some((r) => r.status === "running")),
        Stream.runHead,
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      const delivering = yield* Deferred.make<void>();
      const delivery = yield* prompts
        .execute(
          task,
          "manual",
          Deferred.succeed(delivering, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(delivering);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(watching);
      const [active] = yield* workflows.list({ status: "running" });
      assert.isDefined(active);
      yield* Fiber.interrupt(delivery);
      const stopped = yield* workflows.get(active.runId);
      assert.equal(stopped.run.status, "stopped");
      assert.equal(stopped.steps[0]?.status, "failed");
      assert.deepEqual(yield* notPruned, []);
    }).pipe(Effect.provide(Layer.merge(tasks, reader)));
  }).pipe(
    Effect.provide(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer, ForkHooks.noop)),
  ),
);
