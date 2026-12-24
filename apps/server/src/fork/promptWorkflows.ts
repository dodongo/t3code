import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Workflow from "effect/workflow/Workflow";
import * as WorkflowEngine from "effect/workflow/WorkflowEngine";
import { layerEngineLink, layerKeyValues } from "../workflows/stepServices.ts";
import { WorkflowAgents } from "../workflows/WorkflowAgents.ts";
import * as WorkflowStore from "../workflows/WorkflowStore.ts";
import {
  engineWorkflow,
  layerDefinition,
  step,
  stop,
  subject,
  title,
  workflow,
} from "../workflows/workflow.ts";

const name = "t3/automation";
const stepName = "Deliver prompt";
const input = Schema.Struct({ taskId: Schema.String, trigger: Schema.String });
const delivery = Schema.Struct({ threadId: ThreadId, queued: Schema.Boolean });
type Delivery = Exit.Exit<typeof delivery.Type, unknown>;
const interrupted = "Prompt delivery interrupted. Check the automation before retrying.";
const unavailable = () => Effect.die("Prompt workflows cannot launch independent agent steps.");

export const makePromptWorkflows = Effect.gen(function* () {
  const store = yield* WorkflowStore.make;
  const random = yield* SecureRandom.SecureRandom;
  const storeLayer = Layer.succeed(WorkflowStore.WorkflowStore, store);
  const sql = yield* SqlClient.SqlClient;
  const services = Layer.mergeAll(
    storeLayer,
    layerEngineLink,
    Layer.succeed(WorkflowAgents, {
      start: unavailable,
      result: unavailable,
      interrupt: unavailable,
    }),
    layerKeyValues.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
  );
  const markInterrupted = Effect.fn("PromptWorkflow.markInterrupted")(function* (runId: string) {
    const steps = yield* store.steps(runId);
    if (steps.some((s) => s.name === stepName && s.status === "running")) {
      yield* store.stepEnded(runId, stepName, "failed", interrupted);
    }
    yield* store.runEnded(runId, "stopped", interrupted, null);
    yield* store.enginePruned(runId);
  });
  const recover = Effect.gen(function* () {
    const pending = yield* sql<{ run_id: string }>`SELECT run_id FROM workflow_runs
       WHERE workflow = ${name} AND idempotency_key GLOB ${`${name}/*`}
         AND status IN ('running', 'paused') AND ended_at IS NULL`.pipe(Effect.orDie);
    for (const row of pending) yield* markInterrupted(row.run_id);
  });
  const execute = Effect.fn("PromptWorkflow.execute")(function* (
    task: ScheduledTask,
    trigger: string,
    dispatch: Effect.Effect<Delivery>,
  ) {
    let result: Delivery | undefined;
    const definition = workflow(
      name,
      {
        version: 1,
        payload: input,
        returns: delivery,
      },
      () =>
        Effect.gen(function* () {
          yield* title(`Deliver prompt: ${task.title}`);
          const sent = yield* step.try(
            stepName,
            { returns: delivery },
            Effect.gen(function* () {
              result = yield* dispatch;
              if (Exit.isFailure(result))
                return yield* Effect.fail(
                  "Prompt delivery failed. See the automation for details.",
                );
              return result.value;
            }),
          );
          if (sent.outcome === "failed") return yield* stop(sent.reason);
          yield* subject({ threadId: sent.value.threadId });
          return sent.value;
        }),
    );
    const engine = engineWorkflow(definition).annotate(Workflow.SuspendOnFailure, false);
    const attempt = yield* Effect.exit(
      Effect.gen(function* () {
        const payload = {
          idempotencyKey: `${name}/${yield* random.uuidV4()}`,
          input: { taskId: task.id, trigger },
        };
        const runId = yield* engine.executionId(payload);
        yield* engine.execute(payload).pipe(
          Effect.provide(
            layerDefinition(definition, engine).pipe(
              Layer.provide(services),
              Layer.provideMerge(WorkflowEngine.layerMemory),
            ),
          ),
          Effect.onError(() => markInterrupted(runId)),
          Effect.tap(() => store.enginePruned(runId)),
        );
      }),
    );
    if (Exit.isFailure(attempt)) {
      yield* Effect.logError("Prompt workflow interrupted", attempt.cause);
      return result ?? Exit.failCause(attempt.cause);
    }
    return result ?? Exit.die("Prompt workflow did not dispatch.");
  });
  return { name, storeLayer, execute, recover };
});
