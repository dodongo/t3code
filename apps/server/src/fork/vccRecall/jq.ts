import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const JqLimits = Context.Reference("t3/VccRecall/JqLimits", {
  defaultValue: () => ({ deadlineMs: 5_000, rssKiB: 512 * 1024 }),
});

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const isFailure = Schema.is(OrchestratorMcpFailure);
const groupBudget = 7_200;
const maxLine = 8_192;
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Tuple([Schema.Int]),
      Schema.Tuple([Schema.Int, Schema.Json]),
      Schema.Tuple([Schema.Int, Schema.Null, Schema.String]),
    ]),
  ),
);

interface Group {
  values: Schema.Json[];
  size: number;
  error?: string;
}

type Evaluate = (
  cursor: string,
  item: Schema.Json,
) => Effect.Effect<boolean, OrchestratorMcpFailure>;

export const runJq = Effect.fn("VccRecall.runJq")(function* <E, R>(
  filter: string,
  scan: (evaluate: Evaluate) => Effect.Effect<boolean, E, R>,
) {
  if (filter.includes("\0")) return yield* invalidRequest("jq filter cannot contain NUL.");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const limits = yield* JqLimits;
  const jq = yield* Effect.promise(async () => resolve("jq", platform, environment));
  if (jq === undefined) return yield* invalidRequest("jq was not found on the server PATH.");
  const wrapped = `.seq as $__seq | (try (.item | (def input: error("input is not available"); def inputs: error("inputs is not available");\n${filter}\n) | [$__seq, .]) catch [$__seq, null, (. | tostring)]), [$__seq]`;
  const options = {
    shell: false,
    env: {},
    extendEnv: false,
    cwd: "/",
    killSignal: "SIGKILL",
  } as const;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(jq, ["-c", "--unbuffered", "-L", "/dev/null", "--", wrapped], options),
        )
        .pipe(Effect.mapError(() => invalidRequest("Could not start jq.")));
      const input = yield* Queue.bounded<Uint8Array, Cause.Done>(1);
      const markers = yield* Queue.bounded<Group, OrchestratorMcpFailure>(1);
      const encoder = new TextEncoder();
      let stderr = Buffer.alloc(0);
      const stderrFiber = yield* child.stderr.pipe(
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            if (stderr.length < 2_048) {
              stderr = Buffer.concat([stderr, chunk.subarray(0, 2_048 - stderr.length)]);
            }
          }),
        ),
        Effect.forkScoped,
      );
      yield* Stream.run(Stream.fromQueue(input), child.stdin).pipe(
        Effect.ignore,
        Effect.forkScoped,
      );
      let seq = 0;
      let group: Group = { values: [], size: 0 };
      let pending = "";
      let oversizedLine = false;
      const stdout = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Effect.gen(function* () {
            let offset = 0;
            while (offset < chunk.length) {
              const end = chunk.indexOf("\n", offset);
              const stop = end === -1 ? chunk.length : end;
              if (!oversizedLine && pending.length + stop - offset <= maxLine) {
                pending += chunk.slice(offset, stop);
              } else {
                oversizedLine = true;
                group.size = Infinity;
                group.values = [];
              }
              if (end === -1) break;
              offset = end + 1;
              if (!oversizedLine) {
                const frame = decodeFrame(pending);
                if (frame._tag === "None" || frame.value[0] !== seq) {
                  return yield* invalidRequest("jq filter returned an invalid stream frame.");
                }
                if (frame.value.length === 1) {
                  yield* Queue.offer(markers, group);
                  group = { values: [], size: 0 };
                } else if (frame.value.length === 3) {
                  group.error ??= frame.value[2].replace(/[\p{Cc}\p{Cs}]/gu, " ").slice(0, 70);
                } else if (group.size <= groupBudget) {
                  const value = frame.value[1];
                  const json = yield* encodeJson(value);
                  const escaped = yield* encodeJson(json);
                  group.size += Buffer.byteLength(json) + Buffer.byteLength(escaped);
                  if (group.size <= groupBudget) group.values.push(value);
                  else group.values = [];
                }
              }
              pending = "";
              oversizedLine = false;
            }
          }),
        ),
        Effect.mapError((error) =>
          isFailure(error) ? error : invalidRequest("Could not read jq output."),
        ),
        Effect.forkScoped,
      );
      const exited = Effect.gen(function* () {
        yield* Fiber.join(stdout);
        yield* Fiber.join(stderrFiber).pipe(Effect.ignore);
        return yield* child.exitCode.pipe(
          Effect.mapError(() => invalidRequest("jq filter exited early.")),
        );
      });
      const results: Schema.Json[] = [];
      let errors: { first: string; count: number } | undefined;
      let completed: string | undefined;
      let truncated = false;
      let remaining = groupBudget;
      yield* exited.pipe(
        Effect.matchEffect({
          onFailure: (error) => Queue.fail(markers, error),
          onSuccess: () =>
            Queue.fail(
              markers,
              invalidRequest(
                stderr.toString().startsWith("jq: error:")
                  ? stderr.toString().split("\n", 1)[0]!
                  : "jq filter exited before finishing an item.",
              ),
            ),
        }),
        Effect.forkScoped,
      );
      const work = Effect.gen(function* () {
        const scannedAll = yield* scan((cursor, item) =>
          Effect.gen(function* () {
            seq++;
            const line = yield* encodeJson({ seq, item }).pipe(
              Effect.mapError(() => invalidRequest("Could not encode a jq input item.")),
            );
            if (!(yield* Queue.offer(input, encoder.encode(line + "\n")))) {
              return yield* invalidRequest("jq input closed before finishing an item.");
            }
            const output = yield* Queue.take(markers);
            if (output.size <= groupBudget && output.size > remaining) {
              truncated = true;
              return false;
            }
            if (output.error !== undefined) {
              if (errors === undefined) errors = { first: output.error, count: 1 };
              else errors.count++;
            }
            if (output.size > groupBudget) truncated = true;
            else {
              results.push(...output.values);
              remaining -= output.size;
            }
            completed = cursor;
            return true;
          }),
        );
        if (scannedAll) {
          yield* Queue.end(input);
          const code = yield* exited;
          if (code !== 0)
            return yield* invalidRequest(
              stderr.toString().split("\n", 1)[0] || "jq filter exited early.",
            );
        }
        return scannedAll;
      });
      const memory = Effect.gen(function* () {
        while (true) {
          const rss = yield* spawner
            .string(ChildProcess.make("/bin/ps", ["-o", "rss=", "-p", String(child.pid)], options))
            .pipe(Effect.option);
          if (rss._tag === "Some" && Number(rss.value.trim()) > limits.rssKiB) {
            return yield* invalidRequest(
              "jq filter used too much memory. Project fewer fields or avoid collecting the whole stream.",
            );
          }
          yield* Effect.sleep("50 millis");
        }
      });
      const scannedAll = yield* work.pipe(
        Effect.raceFirst(memory),
        Effect.timeoutOrElse({
          duration: limits.deadlineMs,
          orElse: () =>
            completed === undefined
              ? invalidRequest("jq filter was too slow to finish its first item.")
              : Effect.succeed(false),
        }),
      );
      return {
        results,
        truncated,
        scannedAll,
        ...(errors && { errors }),
        ...(!scannedAll && completed && { next: completed }),
      };
    }),
  );
});
