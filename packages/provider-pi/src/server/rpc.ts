// Pi frames are LF-delimited with trailing CR stripped; readline also splits U+2028/U+2029 and corrupts them.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  MAX_TOOL_OUTPUT_IMAGES,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
} from "@t3tools/shared/toolOutput";

import { isMissingProviderExecutable } from "@t3tools/provider-core/server/errors";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import { PI_T3_SESSION_CWD_STATUS_KEY } from "./mcpExtensionSource.ts";

const STALE_EXTENSION =
  "A Pi extension used an outdated session. Update or disable the extension and retry.";
const NOT_A_DIRECTORY =
  "Pi could not create a directory. Check whether a file blocks the directory path.";
const PiExitHint = Schema.Literals([STALE_EXTENSION, NOT_A_DIRECTORY]);

export class PiRpcError extends Schema.TaggedError<PiRpcError>()("PiRpcError", {
  operation: Schema.String,
  responseRefused: Schema.optional(Schema.Literal(true)),
  processUnavailable: Schema.optional(Schema.Literal(true)),
  detail: Schema.optional(Schema.String),
  exitHint: Schema.optional(PiExitHint),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const message = `Pi RPC ${this.operation} failed${this.detail === undefined ? "" : `: ${this.detail}`}.`;
    return this.exitHint === undefined ? message : `${message} ${this.exitHint}`;
  }
}

export class PiRpcTimeoutError extends Schema.TaggedError<PiRpcTimeoutError>()(
  "PiRpcTimeoutError",
  {
    operation: Schema.String,
    timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  },
) {
  override get message(): string {
    return `Pi RPC ${this.operation} failed: timed out after ${this.timeoutMs}ms.`;
  }
}

export type PiRpcRecord = Record<string, unknown>;

export function piRecordField(input: unknown, key: string): unknown {
  return Predicate.isObject(input) ? input[key] : undefined;
}

export function piRecordString(input: unknown, key: string): string | undefined {
  const value = piRecordField(input, key);
  return Predicate.isString(value) ? value : undefined;
}

export function piRecordNumber(input: unknown, key: string): number | undefined {
  const value = piRecordField(input, key);
  return Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;
}

// Pi provider names and model ids may both contain "/", so a slug only splits
// reliably through the `{provider, id}` pairs `get_available_models` reported.
export function findReportedPiModel(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | undefined {
  if (!Array.isArray(reportedModels)) return undefined;
  for (const model of reportedModels) {
    const provider = piRecordString(model, "provider");
    const modelId = piRecordString(model, "id");
    if (provider !== undefined && modelId !== undefined && `${provider}/${modelId}` === slug)
      return { provider, modelId };
  }
  return undefined;
}

export function resolvePiModelSlug(
  slug: string,
  reportedModels: unknown,
): { provider: string; modelId: string } | null {
  const reported = findReportedPiModel(slug, reportedModels);
  if (reported !== undefined) return reported;
  const separator = slug.indexOf("/");
  if (separator <= 0 || separator === slug.length - 1) return null;
  return { provider: slug.slice(0, separator), modelId: slug.slice(separator + 1) };
}

/** T3 Code runs Anthropic models only through Claude and Gemini models only through Antigravity. */
function piModelOwner(provider: string, modelId: string) {
  const slug = `${provider}/${modelId}`;
  if (/anthropic|claude/i.test(slug)) return { family: "Anthropic", provider: "Claude" };
  if (/gemini/i.test(slug)) return { family: "Gemini", provider: "Antigravity" };
  return undefined;
}

/** Whether T3 Code runs this model through another provider, never through Pi. */
export function isPiExcludedModel(provider: string, modelId: string): boolean {
  return piModelOwner(provider, modelId) !== undefined;
}

/** Why a Pi model may not run, when T3 Code runs it through another provider. */
export function piExcludedModelRefusal(provider: string, modelId: string): string | undefined {
  const owner = piModelOwner(provider, modelId);
  if (owner === undefined) return undefined;
  const article = owner.family === "Anthropic" ? "an" : "a";
  return `Pi's model ${provider}/${modelId} is ${article} ${owner.family} model. T3 Code runs ${owner.family} models only through ${owner.provider}: start the thread with ${owner.provider}, or choose a non-${owner.family} Pi model.`;
}

export interface PiRpcSpawnOptions {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly mcpApps?: boolean;
  /** Puts the running Pi in its agent scope, where the platform can only do that after spawn. */
  readonly hold?: ((pid: number) => Effect.Effect<void>) | undefined;
}

export interface PiRpcConnection {
  readonly send: (record: PiRpcRecord) => Effect.Effect<void, PiRpcError>;
  readonly request: (
    record: PiRpcRecord,
    timeoutMs?: number,
  ) => Effect.Effect<unknown, PiRpcError | PiRpcTimeoutError>;
  readonly sessionCwd: string | undefined;
  readonly events: Queue.Queue<PiRpcRecord, PiRpcError>;
  readonly exited: Effect.Effect<number, PiRpcError>;
  readonly terminate: Effect.Effect<void>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const STDOUT_CLOSE_DIAGNOSIS_TIMEOUT = Duration.millis(250);
const TERMINATION_GRACE = Duration.seconds(1);
const TERMINATION_POLL_INTERVAL = Duration.millis(20);

interface PendingPiRequest {
  readonly command: string;
  readonly stderrLine: number;
  readonly deferred: Deferred.Deferred<unknown, PiRpcError>;
}

// MCP duplicates images in model content and CallToolResult; budget both plus bounded overhead.
const MAX_PI_RECORD_CHARS =
  2 * MAX_TOOL_OUTPUT_IMAGES * MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 8 * 1024 * 1024;

const DROPPED_RECORD_HEAD_CHARS = 256;

interface DroppedPiRecord {
  readonly length: number;
  readonly head: string;
}

function makeJsonlFramer() {
  let buffer = "";
  let dropping = false;
  return (chunk: string) => {
    const lines: string[] = [];
    const dropped: DroppedPiRecord[] = [];
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        if (buffer.length + end - start > MAX_PI_RECORD_CHARS) {
          const head =
            buffer.slice(0, DROPPED_RECORD_HEAD_CHARS) +
            chunk.slice(start, start + Math.max(0, DROPPED_RECORD_HEAD_CHARS - buffer.length));
          dropped.push({ length: buffer.length + end - start, head });
          buffer = "";
          dropping = true;
        } else {
          buffer += chunk.slice(start, end);
        }
      }
      if (newline < 0) break;
      if (!dropping && buffer.length > 0) {
        lines.push(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
      }
      buffer = "";
      dropping = false;
      start = newline + 1;
    }
    return { lines, dropped };
  };
}

// Pi serializes responses as `{ id, type: "response", ... }`, so the id survives in a dropped record's head.
const DROPPED_RESPONSE_ID = /^\{"id":"([^"\\]*)","type":"response"/;

function droppedResponseId(record: DroppedPiRecord): string | undefined {
  return DROPPED_RESPONSE_ID.exec(record.head)?.[1];
}

const UnknownFromJsonString = Schema.fromJsonString(Schema.Unknown);
const decodeJsonLine = Schema.decodeSync(UnknownFromJsonString);
const encodeJsonLine = Schema.encodeSync(UnknownFromJsonString);

const PI_ERROR_DETAIL_MAX_CHARS = 200;

function summarizePiError(error: unknown): string {
  const text = typeof error === "string" ? error : JSON.stringify(error);
  if (text === undefined) return "unknown error";
  return text.length > PI_ERROR_DETAIL_MAX_CHARS
    ? `${text.slice(0, PI_ERROR_DETAIL_MAX_CHARS)}…`
    : text;
}

// Only keep the start of the current line. Neither the line nor a captured value may
// reach errors or logs: extension output can contain credentials and prompts.
function makePiStderrDiagnosticTracker() {
  let prefix = "";
  let hint: typeof PiExitHint.Type | undefined;
  let lineNumber = 0;
  let hintLine = 0;
  let confirmedThrough = 0;

  const classify = () => {
    if (/^Error: This extension ctx is stale after session replacement\b/.test(prefix)) {
      hint = STALE_EXTENSION;
    } else if (/^Error: ENOTDIR: not a directory, mkdir\b/.test(prefix)) {
      hint = NOT_A_DIRECTORY;
    } else if (
      /^(?:\w*Error|error|FATAL ERROR|UnhandledPromiseRejection)(?: \[[^\]]+\])?:/.test(prefix)
    ) {
      hint = undefined;
    } else {
      return;
    }
    hintLine = lineNumber;
  };

  return {
    get lastLine() {
      return lineNumber;
    },
    confirmThrough(line: number) {
      confirmedThrough = Math.max(confirmedThrough, line);
    },
    push(chunk: string) {
      let start = 0;
      while (start < chunk.length) {
        if (!prefix) lineNumber++;
        const newline = chunk.indexOf("\n", start);
        const end = newline < 0 ? chunk.length : newline;
        prefix += chunk.slice(start, Math.min(end, start + 96 - prefix.length));
        if (newline < 0) break;
        classify();
        prefix = "";
        start = newline + 1;
      }
    },
    finish() {
      if (prefix) classify();
      // Allow a crash stack trace, but don't report a much earlier warning.
      return hintLine > confirmedThrough && lineNumber - hintLine <= 64 ? hint : undefined;
    },
  };
}

// Pi 0.84+ may exit 1 during import without any protocol output.
function describePiStdoutClosure(exitCode: number | undefined): string {
  if (exitCode === undefined || !Number.isFinite(exitCode)) {
    return "pi process closed stdout";
  }
  return `pi process exited with code ${exitCode}`;
}

function parsePiRecord(line: string): PiRpcRecord | undefined {
  try {
    const parsed: unknown = decodeJsonLine(line);
    return Predicate.isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `hasExited` is consulted before each signal. Once the original child is
 * gone its pid/pgid can be recycled by the OS, so escalating blindly could
 * deliver SIGKILL to an unrelated process.
 */
const terminatePiProcess = Effect.fn("PiRpc.terminatePiProcess")(function* (
  kill: (signal: NodeJS.Signals) => boolean,
  hasExited: () => boolean,
  groupGone: () => boolean,
) {
  if (hasExited()) return;
  if (!kill("SIGTERM")) return;
  yield* Effect.sleep(TERMINATION_POLL_INTERVAL).pipe(
    Effect.repeat({ until: groupGone }),
    Effect.timeoutOption(TERMINATION_GRACE),
  );
  if (hasExited()) return;
  kill("SIGKILL");
});

const makeTransport = Effect.gen(function* () {
  const pendingRequests = new Map<string, PendingPiRequest>();
  const outgoing = yield* Queue.unbounded<Uint8Array, PiRpcError>();
  const down = yield* Deferred.make<never, PiRpcError>();
  const fail = Effect.fn("PiRpc.failTransport")(function* (error: PiRpcError) {
    const claimed = yield* Deferred.fail(down, error);
    if (!claimed) return false;
    for (const [key, pending] of pendingRequests) {
      pendingRequests.delete(key);
      yield* Deferred.fail(pending.deferred, error);
    }
    yield* Queue.fail(outgoing, error);
    yield* Queue.shutdown(outgoing);
    return true;
  });

  const send =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (record: PiRpcRecord): Effect.fn.Return<void, PiRpcError> {
      const accepted = yield* Queue.offer(
        outgoing,
        new TextEncoder().encode(`${encodeJsonLine(record)}\n`),
      );
      if (!accepted) {
        return yield* Deferred.await(down);
      }
    });

  return { pendingRequests, outgoing, down, send, fail };
});

export const makePiRpcConnection = Effect.fnUntraced(function* (options: PiRpcSpawnOptions) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const scope = yield* Effect.scope;

  const spawnCommand = yield* resolveSpawnCommand(options.command, [...options.args], {
    env: options.env,
  }).pipe(Effect.mapError((cause) => new PiRpcError({ operation: "spawn", cause })));
  const enableApps = options.mcpApps && !spawnCommand.shell;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: { ...options.env, T3_PI_MCP_APPS: enableApps ? "1" : undefined },
        extendEnv: false,
        additionalFds: enableApps ? { fd3: { type: "input" }, fd4: { type: "output" } } : undefined,
        shell: spawnCommand.shell,
        detached: platform !== "win32",
        // On stdin EOF Pi quits without its SIGTERM handler, so the later SIGTERM kills it mid-cleanup.
        stdin: { stream: "pipe", endOnDone: false },
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new PiRpcError({
            operation: "spawn",
            cause,
            ...(isMissingProviderExecutable(cause) ? { processUnavailable: true } : {}),
          }),
      ),
    );

  let childExited = false;
  let diagnosingStdoutClose = false;

  const killProcessGroup = (signal: NodeJS.Signals): boolean => {
    try {
      if (platform === "win32") {
        process.kill(Number(child.pid), signal);
      } else {
        signalProcessGroup(Number(child.pid), signal);
      }
      return true;
    } catch {
      return false;
    }
  };

  const hasExited = (): boolean => {
    if (childExited) return true;
    try {
      if (platform === "win32") process.kill(Number(child.pid), 0);
      else signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch {
      return true;
    }
  };

  // EPERM means a group member is still alive, so only ESRCH ends the SIGTERM grace early.
  const processGroupGone = (): boolean => {
    try {
      signalProcessGroup(Number(child.pid), 0);
      return false;
    } catch (cause) {
      return (cause as NodeJS.ErrnoException | undefined)?.code === "ESRCH";
    }
  };

  // Windows process.kill leaves extension children and pipes alive; taskkill /T reaps the tree.
  const terminateWindowsTree = Effect.gen(function* () {
    if (hasExited()) return;
    const taskkill = yield* spawner.spawn(
      ChildProcess.make(windowsSystem32Path(yield* HostProcess.Environment, "taskkill.exe"), [
        "/PID",
        String(child.pid),
        "/T",
        "/F",
      ]),
    );
    yield* taskkill.exitCode;
  }).pipe(Effect.scoped, Effect.ignore);

  const terminateProcess =
    platform === "win32"
      ? terminateWindowsTree
      : terminatePiProcess(killProcessGroup, hasExited, processGroupGone);

  // Register teardown immediately after spawn so interrupted setup cannot leak a detached process.
  yield* Scope.addFinalizer(scope, terminateProcess.pipe(Effect.ignore, Effect.uninterruptible));
  if (options.hold !== undefined) yield* options.hold(Number(child.pid));

  const events = yield* Queue.unbounded<PiRpcRecord, PiRpcError>();
  const pi = yield* makeTransport;
  const apps = enableApps ? yield* makeTransport : undefined;
  const exitDeferred = yield* Deferred.make<number, PiRpcError>();
  let nextRequestId = 0;
  let sessionCwd: string | undefined;

  const failConnection = Effect.fn("PiRpc.failConnection")(function* (error: PiRpcError) {
    if (!(yield* pi.fail(error))) return;
    if (apps) yield* apps.fail(error);
    yield* Queue.fail(events, error);
  });

  // Reported before LF arrives so the request fails now instead of waiting out its timeout.
  const routeDroppedRecords = Effect.fnUntraced(function* (
    transport: typeof pi,
    dropped: ReadonlyArray<DroppedPiRecord>,
    channel: "stdout" | "fd4",
  ) {
    for (const record of dropped) {
      yield* Effect.logWarning(`Dropping oversized pi ${channel} record.`, {
        recordLength: record.length,
        maxRecordLength: MAX_PI_RECORD_CHARS,
      });
      const id = droppedResponseId(record);
      const pending = id === undefined ? undefined : transport.pendingRequests.get(id);
      if (id === undefined || pending === undefined) continue;
      transport.pendingRequests.delete(id);
      yield* Deferred.fail(
        pending.deferred,
        new PiRpcError({
          operation: pending.command,
          detail: `response is larger than the ${MAX_PI_RECORD_CHARS}-character limit`,
        }),
      );
    }
  });

  const stderrDiagnostic = makePiStderrDiagnosticTracker();
  const routeRecord =
    /* Protocol records and writes include streaming deltas; avoid a span per record. */
    Effect.fnUntraced(function* (transport: typeof pi, record: PiRpcRecord) {
      if (record["type"] === "response" && typeof record["id"] === "string") {
        const pending = transport.pendingRequests.get(record["id"]);
        if (pending !== undefined) {
          transport.pendingRequests.delete(record["id"]);
          if (record["success"] === true) {
            // Stdout can lag stderr. A successful round trip (including the settle probe)
            // only proves Pi survived diagnostics already seen before the request.
            stderrDiagnostic.confirmThrough(pending.stderrLine);
            yield* Deferred.succeed(pending.deferred, record["data"]);
          } else {
            yield* Deferred.fail(
              pending.deferred,
              new PiRpcError({
                operation: String(record["command"] ?? "request"),
                ...(record["success"] === false && record["command"] === pending.command
                  ? { responseRefused: true }
                  : {}),
                detail: summarizePiError(record["error"]),
                ...(record["error"] === undefined ? {} : { cause: record["error"] }),
              }),
            );
          }
          return;
        }
      }
      if (transport !== pi) return;
      if (
        record["type"] === "extension_ui_request" &&
        record["method"] === "setStatus" &&
        record["statusKey"] === PI_T3_SESSION_CWD_STATUS_KEY
      ) {
        sessionCwd = piRecordString(record, "statusText");
        return;
      }
      yield* Queue.offer(events, record);
    });

  // Watch exit before reading stdout so immediate crashes populate exitDeferred for diagnosis.
  yield* child.exitCode.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        Deferred.fail(exitDeferred, new PiRpcError({ operation: "exit", cause })),
      onSuccess: (code) =>
        Effect.suspend(() => {
          childExited = true;
          return Deferred.succeed(exitDeferred, Number(code));
        }),
    }),
    Effect.forkIn(scope),
  );

  const stderrFiber = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        stderrDiagnostic.push(chunk);
        return chunk.trim().length === 0
          ? Effect.void
          : // Log stderr length only; unbounded text may contain credentials or prompts.
            Effect.logDebug("pi stderr", { stderrLength: chunk.length });
      }),
    ),
    Effect.ignore,
    Effect.forkIn(scope),
  );

  const read = Effect.fn("PiRpc.read")(function* (
    source: typeof child.stdout,
    transport: typeof pi,
  ) {
    const channel = transport === pi ? "stdout" : "fd4";
    const frame = makeJsonlFramer();
    yield* source.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.gen(function* () {
          const { lines, dropped } = frame(chunk);
          yield* routeDroppedRecords(transport, dropped, channel);
          for (const line of lines) {
            const record = parsePiRecord(line);
            if (record === undefined) {
              yield* Effect.logDebug(`Dropping non-JSON pi ${channel} line.`, {
                lineLength: line.length,
              });
              continue;
            }
            yield* routeRecord(transport, record);
          }
        }),
      ),
    );
    const flushed = frame("\n");
    yield* routeDroppedRecords(transport, flushed.dropped, channel);
    for (const line of flushed.lines) {
      const trailing = parsePiRecord(line);
      if (trailing !== undefined) yield* routeRecord(transport, trailing);
    }
  });

  yield* read(child.stdout, pi).pipe(
    Effect.matchCauseEffect({
      onFailure: (cause) => failConnection(new PiRpcError({ operation: "read", cause })),
      // The enclosing operation owns the span for this inline handler.
      onSuccess: Effect.fnUntraced(function* () {
        // Claim stdout-close diagnosis before waiting so broken stdin cannot replace the exit error.
        diagnosingStdoutClose = true;
        let exitCode: number | undefined;
        yield* Deferred.await(exitDeferred).pipe(
          Effect.tap((code) => {
            exitCode = code;
            return code === 0 ? Effect.void : Fiber.await(stderrFiber);
          }),
          Effect.ignore,
          Effect.timeoutOption(STDOUT_CLOSE_DIAGNOSIS_TIMEOUT),
          Effect.provideService(Clock.Clock, Clock.Clock.defaultValue()),
        );
        return yield* failConnection(
          new PiRpcError({
            operation: "read",
            ...(exitCode !== undefined ? { processUnavailable: true } : {}),
            detail: describePiStdoutClosure(exitCode),
            exitHint: exitCode ? stderrDiagnostic.finish() : undefined,
          }),
        );
      }),
    }),
    Effect.forkIn(scope),
  );

  // Start the reader first so stdout-close diagnosis can win over broken-pipe stdin.
  yield* Stream.fromQueue(pi.outgoing).pipe(
    Stream.run(child.stdin),
    Effect.catchCause((cause) =>
      diagnosingStdoutClose
        ? Effect.void
        : failConnection(new PiRpcError({ operation: "write", cause })),
    ),
    Effect.forkIn(scope),
  );

  if (apps) {
    yield* Effect.raceFirst(
      read(child.getOutputFd(4), apps),
      Stream.run(Stream.fromQueue(apps.outgoing), child.getInputFd(3)),
    ).pipe(
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          apps.fail(new PiRpcError({ operation: "t3_mcp_app", detail: "app pipe failed", cause })),
        onSuccess: () =>
          apps.fail(new PiRpcError({ operation: "t3_mcp_app", detail: "app pipe closed" })),
      }),
      Effect.forkIn(scope),
    );
  }

  const request = Effect.fn("PiRpc.request")(function* (
    record: PiRpcRecord,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Effect.fn.Return<unknown, PiRpcError | PiRpcTimeoutError> {
    if (record["type"] === "new_session" || record["type"] === "switch_session")
      sessionCwd = undefined;
    const transport = record["type"] === "t3_mcp_app" ? apps : pi;
    if (!transport) {
      return yield* new PiRpcError({ operation: "t3_mcp_app", detail: "app pipe disabled" });
    }
    const id = `t3-${nextRequestId++}`;
    const deferred = yield* Deferred.make<unknown, PiRpcError>();
    const operation = String(record["type"] ?? "request");
    transport.pendingRequests.set(id, {
      deferred,
      command: operation,
      stderrLine: stderrDiagnostic.lastLine,
    });
    const response = Effect.raceFirst(
      Deferred.await(deferred),
      Deferred.await(transport.down),
    ).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new PiRpcTimeoutError({
              operation,
              timeoutMs,
            }),
          ),
      }),
    );
    return yield* transport.send({ ...record, id }).pipe(
      Effect.andThen(response),
      Effect.onError(() => Effect.sync(() => transport.pendingRequests.delete(id))),
    );
  });

  return {
    send: (record: PiRpcRecord) =>
      record["type"] === "t3_mcp_app"
        ? Effect.fail(
            new PiRpcError({ operation: "t3_mcp_app", detail: "app calls require request()" }),
          )
        : pi.send(record),
    request,
    get sessionCwd() {
      return sessionCwd;
    },
    events,
    exited: Deferred.await(exitDeferred),
    terminate: failConnection(
      new PiRpcError({ operation: "terminate", detail: "pi process was stopped" }),
    ).pipe(Effect.andThen(terminateProcess), Effect.ignore, Effect.uninterruptible),
  } satisfies PiRpcConnection;
});
