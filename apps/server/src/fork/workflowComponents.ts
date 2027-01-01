import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HashMap from "effect/HashMap";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { checkOptions, durationOf } from "../workflows/options.ts";
import type { InStep } from "../workflows/stepServices.ts";
import {
  RunContext,
  sleep,
  step,
  text,
  type InRun,
  type StepAttempt,
} from "../workflows/workflow.ts";

function delay(what: string, input: Duration.Input) {
  const millis = Duration.toMillis(durationOf(what, input));
  if (!Number.isSafeInteger(millis) || millis < 1) {
    throw new Error(`${what} must be a positive finite number of whole milliseconds.`);
  }
  return millis;
}

/**
 * A durable timer and its graph node. Supply a unique key to run for each visit.
 * For one sequential loop per component, read resume once before the loop and pass
 * the next iteration's complete JSON state to run. Restart or eviction replays the journal.
 */
export function waitStep<A extends Schema.Json = never>(options: {
  readonly id: string;
  readonly prefix?: string;
  readonly duration: Duration.Input;
  readonly to: string;
}) {
  checkOptions("waitStep", options, ["id", "prefix", "duration", "to"]);
  const { id, prefix = id, to } = options;
  const duration = delay("waitStep duration", options.duration);
  type Checkpoint = Pick<RunContext["Service"], "names" | "nextTitle"> & {
    state: string;
    protectedUntil: number;
  };
  const stateCodec = Schema.fromJsonString(Schema.Unknown);
  const encodeState = Schema.encodeEffect(stateCodec);
  const decodeState = Schema.decodeSync(stateCodec);
  const checkpoints = new WeakMap<RunContext["Service"]["store"], Map<string, Checkpoint>>();
  return {
    node: {
      id,
      step: `${prefix}-*`,
      label: `Wait ${Duration.format(Duration.millis(duration))}`,
      next: [{ to, label: "Timer elapsed" }],
    },
    resume: Effect.map(RunContext, (run) => {
      const saved = checkpoints.get(run.store)?.get(run.runId);
      if (saved === undefined) return undefined;
      let names = saved.names;
      for (const [key, bits] of run.names) {
        const prior = Option.getOrUndefined(HashMap.get(names, key)) ?? 0n;
        names = HashMap.set(names, key, prior | bits);
      }
      run.names = names;
      run.nextTitle = saved.nextTitle;
      return decodeState(saved.state) as A;
    }),
    run: (key: string, next?: A) => {
      const timer = sleep(`${prefix}-${key}`, duration);
      if (next === undefined) return timer;
      return Effect.andThen(
        timer,
        Effect.gen(function* () {
          const run = yield* RunContext;
          if (HashMap.size(run.names) > 16384) return;
          const now = yield* Clock.currentTimeMillis;
          const runs = checkpoints.get(run.store) ?? new Map<string, Checkpoint>();
          const oldest = runs.entries().next();
          const full = runs.size >= 16 && !runs.has(run.runId);
          if (full && !oldest.done && oldest.value[1].protectedUntil > now) return;
          const state = yield* Effect.orDie(encodeState(next));
          if (state.length > 1024 * 1024) return;
          checkpoints.set(run.store, runs);
          if (full && !oldest.done) runs.delete(oldest.value[0]);
          runs.delete(run.runId);
          runs.set(run.runId, {
            names: run.names,
            nextTitle: run.nextTitle,
            state,
            protectedUntil: now + 2 * duration,
          });
        }),
      );
    },
  };
}

/** Wrap a repeatable step matching `target-*`. Each retry journals the delay before the next attempt. */
export function retryWithBackoff(options: {
  readonly id: string;
  readonly target: string;
  readonly retries: number;
  readonly initialDelay: Duration.Input;
  readonly multiplier?: number;
}) {
  checkOptions("retryWithBackoff", options, [
    "id",
    "target",
    "retries",
    "initialDelay",
    "multiplier",
  ]);
  const { id, target, retries, multiplier = 2 } = options;
  if (!Number.isInteger(retries) || retries < 1 || retries > 32) {
    throw new Error("retryWithBackoff retries must be an integer from 1 to 32.");
  }
  if (!Number.isFinite(multiplier) || multiplier < 1) {
    throw new Error("retryWithBackoff multiplier must be finite and at least 1.");
  }
  const initial = delay("retryWithBackoff initialDelay", options.initialDelay);
  const delays = Array.from({ length: retries }, (_, i) =>
    delay("retryWithBackoff delay", Math.round(initial * multiplier ** i)),
  );
  const schedule =
    delays.length <= 3
      ? delays.map((ms) => Duration.format(Duration.millis(ms))).join(", ")
      : `${retries} retries from ${Duration.format(Duration.millis(initial))} × ${multiplier}`;
  return {
    node: {
      id,
      step: `${id}-*`,
      label: `Retry with backoff · ${schedule}`,
      next: [{ to: target, label: "Retry ready" }],
    },
    run: Effect.fn("workflow.retryWithBackoff")(function* <A, I, E>(
      key: string,
      returns: Schema.Codec<A, I>,
      code: Effect.Effect<A, E, InStep>,
    ): Effect.fn.Return<StepAttempt<A>, never, InRun> {
      const visit = encodeURIComponent(key);
      const result = Schema.Union([
        Schema.Struct({ outcome: Schema.Literal("done"), value: returns }),
        Schema.Struct({ outcome: Schema.Literal("failed"), reason: Schema.String }),
        Schema.Struct({
          outcome: Schema.Literal("retry"),
          reason: Schema.String,
          delayMs: Schema.Number,
        }),
      ]);
      for (let attempt = 0; ; attempt++) {
        const name = `${target}-${visit}${attempt === 0 ? "" : `/${attempt}`}`;
        const delayMs = delays[attempt];
        const value = yield* step(
          name,
          { returns: result },
          code.pipe(
            Effect.map((value) => ({ outcome: "done" as const, value })),
            Effect.catchCause((cause) => {
              if (Cause.hasInterrupts(cause)) return Effect.interrupt;
              const reason = text(Cause.squash(cause));
              return Effect.succeed(
                delayMs === undefined
                  ? { outcome: "failed" as const, reason }
                  : { outcome: "retry" as const, reason, delayMs },
              );
            }),
          ),
        );
        if (value.outcome !== "retry") return value;
        yield* sleep(`${id}-${visit}/${attempt + 1}`, value.delayMs);
      }
    }),
  };
}
