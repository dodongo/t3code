import {
  CommandId,
  MessageId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type ProviderThreadId,
  type ProviderSessionId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { eventStreamResponse } from "../../eventStreamResponse.ts";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import type { McpInvocationScope, McpThreadCaller } from "../../mcp/McpInvocationContext.ts";
import type { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";

const taskId = Schema.String.check(
  Schema.isPattern(/^codemode-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
);
const decode = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      taskId,
      status: Schema.Literal("running"),
      startedAtMs: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 })),
      ),
      stopAck: Schema.optional(Schema.Literal(true)),
      timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
    }),
    Schema.Struct({ taskId, status: Schema.Literal("stop") }),
    Schema.Struct({ taskId, status: Schema.Literal("stopped") }),
    Schema.Struct({
      taskId,
      status: Schema.Literals(["succeeded", "failed"]),
      text: Schema.String,
    }),
  ]),
);

type StopOutcome = "stopped" | "unconfirmed" | "not_running" | "unsupported";

interface Task {
  readonly startedAt: string;
  readonly stopAck: boolean;
  readonly acknowledged: Deferred.Deferred<boolean>;
  readonly publish: Effect.Effect<void>;
  readonly caller: McpThreadCaller;
  readonly id: string;
  readonly runId: RunId;
  readonly provider: ProviderThreadId;
  readonly session: OrchestrationV2ProviderThread["providerSessionId"];
  readonly done: Deferred.Deferred<"stopped" | "finished">;
  readonly lock: Semaphore.Semaphore;
  readonly publication: Semaphore.Semaphore;
}

interface Services {
  readonly ids: IdAllocatorV2["Service"];
  readonly sink: Pick<EventSinkV2["Service"], "writeIfProviderThreadUnchanged">;
  readonly projections: Pick<
    ProjectionStoreV2["Service"],
    "getThreadRecords" | "getThreadShell" | "hasRunInterruptRequest"
  >;
  readonly threads: Pick<ThreadManagementServiceShape, "dispatch">;
}

export const makeCodemodeTasks = Effect.gen(function* () {
  const publications = yield* RcMap.make({ lookup: (_: ThreadId) => Semaphore.make(1) });
  const active = new Map<string, Task>();
  const sessionLeases = (instance: string) => instance === "pi" || instance === "antigravity";
  const acceptsCodemode = (instance: string) =>
    instance === "codex-stack" || instance === "claudeAgent" || sessionLeases(instance);
  const isProviderTask = (task: OrchestrationV2PendingBackgroundTask) =>
    !task.taskId.startsWith("codemode-") || task.description !== "Codemode script";
  const hasProviderTasks = (thread: OrchestrationV2ProviderThread) =>
    acceptsCodemode(thread.providerInstanceId)
      ? (thread.pendingBackgroundTasks?.some(isProviderTask) ?? false)
      : (thread.pendingBackgroundTasks?.length ?? 0) > 0;
  const overlay = (thread: OrchestrationV2ProviderThread): OrchestrationV2ProviderThread => {
    if (!acceptsCodemode(thread.providerInstanceId)) return thread;
    const others = (thread.pendingBackgroundTasks ?? []).filter(isProviderTask);
    if (thread.status === "active" || thread.status === "idle") {
      for (const task of active.values()) {
        if (task.provider === thread.id && task.session === thread.providerSessionId) {
          others.push({
            kind: "background_task",
            description: "Codemode script",
            startedAt: task.startedAt,
            ...(task.stopAck ? { canStop: true as const } : {}),
            taskId: task.id,
            awaited: true,
            runId: task.runId,
          });
        }
      }
    }
    return {
      ...thread,
      contextUsage: thread.contextUsage ?? null,
      goal: thread.goal ?? null,
      pendingBackgroundTasks: others,
    };
  };
  const stop = (
    threadId: ThreadId,
    credential?: string,
    provider?: OrchestrationV2ProviderThread,
  ) => {
    for (const task of active.values()) {
      if (
        task.caller.threadId !== threadId ||
        (credential !== undefined && task.caller.providerSessionId !== credential)
      )
        continue;
      if (
        provider &&
        (task.provider !== provider.id ||
          (provider.providerSessionId === task.session &&
            (provider.status === "active" || provider.status === "idle")))
      )
        continue;
      active.delete(task.id);
      Deferred.doneUnsafe(task.done, Effect.succeed("stopped" as const));
      Deferred.doneUnsafe(task.acknowledged, Effect.succeed(false));
    }
  };
  const stopTask = Effect.fn("CodemodeTasks.stopTask")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly taskId: string;
  }): Effect.fn.Return<StopOutcome> {
    const task = active.get(input.taskId);
    if (!task || task.caller.threadId !== input.threadId || task.runId !== input.runId)
      return "not_running";
    if (!task.stopAck) return "unsupported";
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const current = yield* task.lock.withPermits(1)(
          Effect.sync(() => {
            if (active.get(task.id) !== task) return false;
            Deferred.doneUnsafe(task.done, Effect.succeed("stopped" as const));
            return true;
          }),
        );
        if (!current) return "not_running" as const;
        const confirmed = yield* Deferred.await(task.acknowledged).pipe(
          Effect.interruptible,
          Effect.timeoutOption("5 seconds"),
        );
        if (active.get(task.id) === task) {
          active.delete(task.id);
          yield* task.publish;
        }
        return Option.getOrElse(confirmed, () => false)
          ? ("stopped" as const)
          : ("unconfirmed" as const);
      }),
    );
  });

  const pending = (threadId: ThreadId) =>
    active.values().some((task) => task.caller.threadId === threadId);
  const pendingForSession = (session: ProviderSessionId) =>
    active.values().some((task) => task.session === session);
  const bind = ({ ids, sink, projections, threads }: Services) => {
    const publish = Effect.fn("CodemodeTasks.publish")(
      function* (task: Task) {
        const { threadId } = task.caller;
        for (let attempt = 0; attempt < 4; attempt++) {
          const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
            "providerThreads",
          ]);
          const expected = providerThreads.find(
            (p) => p.id === task.provider && p.providerSessionId === task.session,
          );
          if (
            thread.archivedAt !== null ||
            thread.deletedAt !== null ||
            !expected ||
            (expected.status !== "active" && expected.status !== "idle")
          )
            return false;
          const before = expected.pendingBackgroundTasks ?? [];
          const after = overlay(expected).pendingBackgroundTasks ?? [];
          if (
            before.length === after.length &&
            before.every(
              (entry, index) =>
                entry.taskId === after[index]?.taskId && entry.runId === after[index]?.runId,
            )
          )
            return true;
          const now = yield* DateTime.now;
          const { committed } = yield* sink.writeIfProviderThreadUnchanged({
            expected,
            events: [
              {
                id: yield* ids.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: expected.driver,
                providerInstanceId: expected.providerInstanceId,
                occurredAt: now,
                payload: { ...expected, updatedAt: now },
              },
            ],
          });
          if (committed) return true;
        }
        return false;
      },
      (effect, task) => task.publication.withPermits(1)(effect),
    );
    const finish = (task: Task, failed: boolean, text: string, fromWorker = false) =>
      task.lock.withPermits(1)(
        Effect.gen(function* () {
          if (active.get(task.id) !== task) return 204;
          if (Deferred.isDoneUnsafe(task.done)) {
            if (fromWorker) yield* Deferred.succeed(task.acknowledged, true);
            return 204;
          }
          const { threadId, providerInstanceId } = task.caller;
          const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
            "providerThreads",
          ]);
          const current =
            thread.archivedAt === null &&
            thread.deletedAt === null &&
            thread.activeProviderThreadId === task.provider &&
            providerThreads.some(
              (p) =>
                p.id === task.provider &&
                p.providerSessionId === task.session &&
                p.providerInstanceId === providerInstanceId &&
                (p.status === "idle" || p.status === "active"),
            );
          if (current && active.get(task.id) === task) {
            const summary = `Codemode ${task.id} ${failed ? "failed" : "completed"}`;
            const messageId = MessageId.make(
              `codemode:${task.caller.providerSessionId}:${task.id}`,
            );
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`provider-continuation:${messageId}`),
              threadId,
              messageId,
              text: `${summary}:\n${text}`,
              notification: {
                source: { kind: "background_task" },
                sourceRunId: task.runId,
                outcome: failed ? "failed" : "completed",
                summary,
              },
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
            });
          }
          active.delete(task.id);
          if (
            !(yield* publish(task).pipe(
              Effect.ensuring(Deferred.succeed(task.done, "finished")),
            )) &&
            current
          )
            yield* Effect.logWarning("Could not clear finished Codemode task", {
              threadId,
              taskId: task.id,
            });
          return current ? 204 : 409;
        }),
      );
    return (
      request: HttpServerRequest.HttpServerRequest,
      invocation: McpInvocationScope,
      refreshCredential: Effect.Effect<boolean>,
    ) =>
      Effect.gen(function* () {
        const caller = invocation.thread;
        if (
          !caller ||
          invocation.client ||
          request.method !== "POST" ||
          !acceptsCodemode(caller.providerInstanceId)
        )
          return 403;
        const body = Option.getOrUndefined(
          decode(
            yield* request.json.pipe(
              Effect.interruptible,
              Effect.timeout("10 seconds"),
              Effect.orElseSucceed(() => null),
            ),
          ),
        );
        if (!body) return 400;
        const existing = active.get(body.taskId);
        if (body.status !== "running") {
          if (
            !existing ||
            existing.caller.providerSessionId !== caller.providerSessionId ||
            existing.caller.providerInstanceId !== caller.providerInstanceId ||
            existing.caller.threadId !== caller.threadId
          )
            return 404;
          if (body.status === "stop") {
            if (caller.providerInstanceId !== "pi") return 403;
            const outcome = yield* stopTask({
              threadId: caller.threadId,
              runId: existing.runId,
              taskId: body.taskId,
            });
            return outcome === "stopped" ? 204 : 409;
          }
          if (body.status === "stopped") {
            if (!Deferred.isDoneUnsafe(existing.done)) return 409;
            yield* Deferred.succeed(existing.acknowledged, true);
            return 204;
          }
          return yield* Effect.uninterruptible(
            finish(existing, body.status === "failed", body.text, true),
          );
        }
        const shell = yield* projections.getThreadShell(caller.threadId);
        if (
          !shell?.activeRunId ||
          shell.archivedAt !== null ||
          shell.deletedAt !== null ||
          !shell.activeProviderThreadId
        )
          return 409;
        const { providerThreads } = yield* projections.getThreadRecords(caller.threadId, [
          "providerThreads",
        ]);
        const provider = providerThreads.find(
          (p) =>
            p.id === shell.activeProviderThreadId &&
            p.providerInstanceId === caller.providerInstanceId,
        );
        const publication = yield* RcMap.get(publications, caller.threadId);
        if (!provider || active.has(body.taskId)) return 409;
        const siblings = active
          .values()
          .filter((t) => t.caller.threadId === caller.threadId)
          .toArray();
        if (siblings.length >= 16) return 429;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const task: Task = {
          publication,
          startedAt: DateTime.formatIso(
            DateTime.makeUnsafe(Math.min(now, body.startedAtMs ?? now)),
          ),
          stopAck: body.stopAck === true,
          acknowledged: Deferred.makeUnsafe(),
          publish: Effect.suspend(() => publish(task)).pipe(Effect.ignore({ log: true })),
          id: body.taskId,
          provider: provider.id,
          session: provider.providerSessionId,
          caller,
          runId: shell.activeRunId,
          done: Deferred.makeUnsafe(),
          lock: Semaphore.makeUnsafe(1),
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => active.set(task.id, task)),
          () =>
            Effect.gen(function* () {
              if (
                Deferred.isDoneUnsafe(task.done) &&
                (active.get(task.id) === task || (yield* Deferred.await(task.done)) === "finished")
              )
                return;
              if (active.get(task.id) === task) active.delete(task.id);
              yield* task.publish;
            }),
        );
        if (
          (yield* projections.hasRunInterruptRequest(caller.threadId, task.runId)) ||
          !(yield* publish(task)) ||
          active.get(task.id) !== task
        )
          return 409;
        const deadlineMs = Math.min(2_147_483_647, body.timeoutMs + 60000);
        const wait = Deferred.await(task.done).pipe(
          Effect.timeoutOption(deadlineMs),
          Effect.flatMap((done) =>
            Option.isSome(done)
              ? Effect.void
              : finish(
                  task,
                  true,
                  "Background worker did not report a result before its delivery deadline.",
                ),
          ),
          Effect.ignore({ log: true }),
        );
        const hourMs = 60 * 60 * 1_000;
        const lease =
          deadlineMs <= hourMs
            ? wait
            : Effect.raceFirst(
                wait,
                refreshCredential.pipe(
                  Effect.delay(hourMs),
                  Effect.repeat({ while: (valid) => valid }),
                ),
              );
        return eventStreamResponse(
          Stream.make("ready").pipe(
            Stream.concat(Stream.fromEffectDrain(lease)),
            Stream.ensuring(
              finish(task, true, "Codemode lost its connection before reporting a result.").pipe(
                Effect.ignore({ log: true }),
              ),
            ),
          ),
          () => Effect.succeed("{}"),
        );
      }).pipe(
        Effect.interruptible,
        Effect.orElseSucceed(() => 503),
        Effect.map((result) =>
          typeof result === "number" ? HttpServerResponse.empty({ status: result }) : result,
        ),
      );
  };
  return {
    sessionLeases,
    overlay,
    hasProviderTasks,
    pending,
    pendingForSession,
    stop,
    stopTask,
    bind,
  };
});
