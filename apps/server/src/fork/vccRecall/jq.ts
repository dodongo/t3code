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

const toWellFormedJson = (value: Schema.Json): Schema.Json => {
  if (typeof value === "string") return value.toWellFormed();
  if (Array.isArray(value)) return value.map(toWellFormedJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key.toWellFormed(), toWellFormedJson(entry)]),
    );
  }
  return value;
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const isFailure = Schema.is(OrchestratorMcpFailure);
export interface RecallPage {
  readonly results: ReadonlyArray<Schema.Json>;
  readonly truncated: boolean;
  readonly scannedAll: boolean;
  readonly errors?: { readonly first: string; readonly count: number };
  readonly next?: string;
}

const sandboxArgs = ["-c", "--unbuffered", "-L", "/dev/null"] as const;
const jsonTokens = /"(?:[^"\\]|\\.)*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/gu;
const normalizeDecimal = (value: string) => {
  const [mantissa = "", exponent = "0"] = value.toLowerCase().split("e");
  const negative = mantissa.startsWith("-");
  const [whole = "", fraction = ""] = (negative ? mantissa.slice(1) : mantissa).split(".");
  const digits = (whole + fraction).replace(/^0+/u, "");
  if (digits.length === 0) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const significant = digits.slice(0, end);
  return `${negative ? "-" : ""}${significant}e${BigInt(exponent) + BigInt(digits.length - significant.length - fraction.length)}`;
};

const changesNumericValue = (source: string) => {
  const value = Number(source);
  if (!Number.isFinite(value)) return true;
  const encoded = JSON.stringify(value);
  return source !== encoded && normalizeDecimal(source) !== normalizeDecimal(encoded);
};

const sanitizeDiagnostic = (message: string, limit: number) =>
  message.slice(0, limit).replace(/[\p{Cc}\p{Cs}]/gu, " ");

const readDiagnostic = (child: ChildProcessSpawner.ChildProcessHandle) =>
  Stream.runFold(
    child.stderr,
    () => Buffer.alloc(0),
    (bytes, chunk) =>
      bytes.length >= 2_048
        ? bytes
        : Buffer.concat([bytes, chunk.subarray(0, 2_048 - bytes.length)]),
  ).pipe(
    Effect.map((bytes) => sanitizeDiagnostic(bytes.toString().split("\n", 1)[0] ?? "", 300)),
    Effect.orElseSucceed(() => ""),
  );

const groupBudget = 7_200;
const maxLine = 6 * groupBudget + 64;
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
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
  onTimeout: (snapshot: () => RecallPage | undefined) => void,
  scan: (evaluate: Evaluate) => Effect.Effect<boolean, E, R>,
) {
  if (filter.includes("\0")) return yield* invalidRequest("jq filter cannot contain NUL.");
  if (!filter.isWellFormed()) {
    return yield* invalidRequest("jq filter must be well-formed Unicode.");
  }
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolve = yield* SpawnExecutableResolution;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const limits = yield* JqLimits;
  const jq = yield* Effect.promise(async () => resolve("jq", platform, environment));
  if (jq === undefined) return yield* invalidRequest("jq was not found on the server PATH.");
  const wrapped = `.seq as $__seq | (try (.item | (def input: error("input is not available"); def inputs: error("inputs is not available"); def input_line_number: error("input_line_number is not available"); def now: error("now is not available; filter on .time instead"); (\n${filter}\n)) | [$__seq, .]) catch [$__seq, null, (tostring | .[:200])]), [$__seq]`;
  const options = {
    shell: false,
    env: {},
    extendEnv: false,
    cwd: "/",
    killSignal: "SIGKILL",
  } as const;
  const memoryWatch = Effect.fn("VccRecall.watchJqMemory")(function* (
    child: ChildProcessSpawner.ChildProcessHandle,
  ) {
    while (true) {
      yield* Effect.sleep("50 millis");
      const rss = yield* Effect.scoped(
        Effect.gen(function* () {
          const sample = yield* spawner.spawn(
            ChildProcess.make("/bin/ps", ["-o", "rss=", "-p", String(child.pid)], options),
          );
          return yield* Effect.all(
            [
              sample.exitCode,
              sample.stdout.pipe(
                Stream.drainFork(sample.stderr),
                Stream.decodeText(),
                Stream.mkString,
              ),
            ],
            { concurrency: "unbounded" },
          );
        }),
      ).pipe(Effect.timeout("1 second"), Effect.option);
      const sample = rss._tag === "Some" && rss.value[0] === 0 ? rss.value[1].trim() : "";
      if (!/^\d+$/u.test(sample)) {
        const running = yield* child.isRunning.pipe(Effect.orElseSucceed(() => true));
        if (!running) return yield* Effect.never;
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Could not measure jq memory while the filter was running.",
        });
      }
      if (Number(sample) > limits.rssKiB) {
        return yield* invalidRequest(
          "jq filter used too much memory. Project fewer fields or avoid collecting the whole stream.",
        );
      }
    }
  });
  yield* Effect.scoped(
    Effect.gen(function* () {
      const check = yield* spawner
        .spawn(
          ChildProcess.make(
            jq,
            [
              ...sandboxArgs,
              "-n",
              "--",
              `def __check_grouped: (\n${filter}\n); def __check: \n${filter}\n; empty | (__check_grouped, __check)`,
            ],
            options,
          ),
        )
        .pipe(Effect.mapError(() => invalidRequest("Could not start jq to check the filter.")));
      yield* Effect.all([check.exitCode, readDiagnostic(check), Stream.runDrain(check.stdout)], {
        concurrency: "unbounded",
      }).pipe(
        Effect.mapError(() => invalidRequest("Could not check the jq filter.")),
        Effect.flatMap(([code, diagnostic]) =>
          code === 0 ? Effect.void : invalidRequest(diagnostic || "Invalid jq filter."),
        ),
        Effect.raceFirst(memoryWatch(check)),
      );
    }),
  );
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner
        .spawn(ChildProcess.make(jq, [...sandboxArgs, "--", wrapped], options))
        .pipe(Effect.mapError(() => invalidRequest("Could not start jq.")));
      const input = yield* Queue.bounded<Uint8Array, Cause.Done>(1);
      const markers = yield* Queue.bounded<Group, OrchestratorMcpFailure>(1);
      const encoder = new TextEncoder();
      const stderrFiber = yield* readDiagnostic(child).pipe(Effect.forkScoped);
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
              const marker = `[${seq}]`;
              const limit = group.size > groupBudget ? marker.length : maxLine;
              if (!oversizedLine && pending.length + stop - offset <= limit) {
                pending += chunk.slice(offset, stop);
              } else {
                oversizedLine = true;
                group.size = Infinity;
                group.values = [];
              }
              if (end === -1) break;
              offset = end + 1;
              if (!oversizedLine && pending === marker) {
                yield* Queue.offer(markers, group);
                group = { values: [], size: 0 };
              } else if (!oversizedLine && group.size <= groupBudget) {
                let lossyNumber = false;
                const frame = decodeFrame(
                  pending.replace(jsonTokens, (token, number: string | undefined) => {
                    if (number === undefined || !changesNumericValue(number)) return token;
                    lossyNumber = true;
                    return "null";
                  }),
                );
                if (frame._tag === "None" && pending.startsWith(`[${seq},`)) {
                  group.error ??= "jq could not print this value as JSON.";
                } else if (frame._tag === "None" || frame.value[0] !== seq) {
                  return yield* invalidRequest("jq filter returned an invalid stream frame.");
                } else if (frame.value.length === 3) {
                  group.error ??= sanitizeDiagnostic(frame.value[2], 70);
                } else if (lossyNumber) {
                  group.error ??= "jq returned a number that cannot round-trip through JSON.";
                } else {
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
        const stderr = yield* Fiber.join(stderrFiber);
        const code = yield* child.exitCode.pipe(
          Effect.mapError(() => invalidRequest("jq filter exited early.")),
        );
        return { code, stderr };
      });
      const results: Schema.Json[] = [];
      let errors: { first: string; count: number } | undefined;
      let completed: string | undefined;
      let truncated = false;
      let remaining = groupBudget;
      yield* exited.pipe(
        Effect.matchEffect({
          onFailure: (error) => Queue.fail(markers, error),
          onSuccess: ({ stderr }) =>
            Queue.fail(
              markers,
              invalidRequest(
                stderr.startsWith("jq: error:")
                  ? stderr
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
            const line = yield* encodeJson({ seq, item: toWellFormedJson(item) }).pipe(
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
          const { code, stderr } = yield* exited;
          if (code !== 0) return yield* invalidRequest(stderr || "jq filter exited early.");
        }
        return scannedAll;
      });
      const page = (scannedAll: boolean): RecallPage => ({
        results,
        truncated,
        scannedAll,
        ...(errors && { errors }),
        ...(!scannedAll && completed && { next: completed }),
      });
      onTimeout(() => (completed === undefined ? undefined : page(false)));
      return page(yield* work.pipe(Effect.raceFirst(memoryWatch(child))));
    }),
  );
});
