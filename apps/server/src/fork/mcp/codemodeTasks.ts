import {
  CommandId,
  MessageId,
  type TurnItemId,
  type ProviderThreadId,
  type ProviderSessionId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2GetTurnItemInput,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { derive, type IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import {
  collectAssistantCitations,
  expandAssistantCitationsForProvider,
} from "@t3tools/shared/assistantCitations";
import {
  CODEMODE_TASK_ID,
  isCodemodeResultNotification,
} from "@t3tools/shared/orchestrationV2Timeline";
import {
  codemodeOperation,
  codemodeOriginId,
  codemodeTaskLabel,
  codemodeScriptPreview,
  codemodeTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { eventStreamResponse } from "../../eventStreamResponse.ts";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type { McpInvocationScope, McpThreadCaller } from "../../mcp/McpInvocationContext.ts";
import type { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import type { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { queuedRunsInDeliveryOrder } from "../../orchestration-v2/QueuedRunOrder.ts";
import type { ThreadManagementServiceShape } from "../../orchestration-v2/ThreadManagementService.ts";
import { projectTurnItemForDetail } from "../../orchestration-v2/WireProjection.ts";

const taskId = Schema.String.check(Schema.isPattern(CODEMODE_TASK_ID));
const isTaskId = Schema.is(taskId);
const decode = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      taskId,
      status: Schema.Literal("prepare"),
      timeoutMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
    }),
    Schema.Struct({ taskId, status: Schema.Literal("release") }),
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

interface Owner {
  readonly namespace: string;
  readonly id: string;
  readonly caller: McpThreadCaller;
  readonly runId: RunId;
  readonly nodeId: NonNullable<OrchestrationV2Run["rootNodeId"]>;
  readonly provider: ProviderThreadId;
  readonly session: ProviderSessionId;
  readonly expiresAt: number;
  task?: Task;
  releasedInline?: boolean;
}
interface Task {
  source?: { itemId: TurnItemId; description: string };
  operation?: string | undefined;
  readonly startedAt: string;
  readonly stopAck: boolean;
  readonly acknowledged: Deferred.Deferred<boolean>;
  readonly publish: Effect.Effect<void>;
  readonly caller: McpThreadCaller;
  readonly id: string;
  readonly runId: RunId;
  readonly provider: ProviderThreadId;
  readonly session: ProviderSessionId;
  readonly done: Deferred.Deferred<"stopped" | "finished">;
  readonly lock: Semaphore.Semaphore;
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
  const owners = new Map<string, Owner>();
  const resolveOwner = (token: string, invocation: McpInvocationScope, now: number) => {
    const owner = owners.get(token);
    const caller = invocation.thread;
    if (
      !owner ||
      !caller ||
      invocation.client ||
      caller.threadId !== owner.caller.threadId ||
      caller.providerInstanceId !== owner.caller.providerInstanceId ||
      caller.providerSessionId !== owner.caller.providerSessionId
    )
      return;
    const state = (time: number, displayPipe = false): "inline" | "running" | "closed" => {
      if (displayPipe && owner.releasedInline) return "inline";
      if (owners.get(token) !== owner || time >= owner.expiresAt) return "closed";
      if (!owner.task) return "inline";
      return active.get(owner.id) === owner.task && !Deferred.isDoneUnsafe(owner.task.done)
        ? "running"
        : "closed";
    };
    if (state(now) === "closed") return;
    return {
      id: owner.id,
      namespace: owner.namespace,
      runId: owner.runId,
      nodeId: owner.nodeId,
      state,
    } as const;
  };
  const sessionLeases = (instance: string) => instance === "pi" || instance === "antigravity";
  const acceptsCodemode = (instance: string) =>
    instance === "codex-stack" || instance === "claudeAgent" || sessionLeases(instance);
  const recordLaunch = (item: OrchestrationV2TurnItem) => {
    if (active.size === 0 || item.type !== "dynamic_tool" || item.status !== "completed") return;
    const id = codemodeTaskId(item);
    const task = id && active.get(id);
    if (
      !task ||
      task.source ||
      item.threadId !== task.caller.threadId ||
      item.runId !== task.runId ||
      item.providerThreadId !== task.provider
    )
      return;
    task.source = {
      itemId: item.id,
      description: codemodeScriptPreview(item) ?? "Codemode script",
    };
    task.operation = codemodeOperation(item);
    return task.publish;
  };
  const isProviderTask = (task: OrchestrationV2PendingBackgroundTask) =>
    task.kind !== "background_task" ||
    !isTaskId(task.taskId) ||
    (task.itemId === undefined && task.description !== "Codemode script");
  const hasProviderTasks = (thread: OrchestrationV2ProviderThread) =>
    acceptsCodemode(thread.providerInstanceId)
      ? (thread.pendingBackgroundTasks?.some(isProviderTask) ?? false)
      : (thread.pendingBackgroundTasks?.length ?? 0) > 0;
  const canHoldTasks = ({ status }: OrchestrationV2ProviderThread) =>
    status === "active" || status === "idle" || status === "not_loaded";
  const owns = (task: Task, thread: OrchestrationV2ProviderThread) =>
    task.caller.threadId === thread.appThreadId &&
    task.provider === thread.id &&
    task.session === thread.providerSessionId;
  const overlay = (thread: OrchestrationV2ProviderThread): OrchestrationV2ProviderThread => {
    if (!acceptsCodemode(thread.providerInstanceId)) return thread;
    const others = (thread.pendingBackgroundTasks ?? []).filter(isProviderTask);
    if (canHoldTasks(thread)) {
      for (const task of active.values()) {
        if (owns(task, thread)) {
          others.push({
            kind: "background_task",
            ...(task.source ?? { description: "Codemode script" }),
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
    for (const [key, owner] of owners) {
      if (
        owner.caller.threadId === threadId &&
        (!credential || owner.caller.providerSessionId === credential) &&
        (!provider ||
          (provider.id === owner.provider &&
            (owner.session !== provider.providerSessionId || !canHoldTasks(provider))))
      )
        owners.delete(key);
    }
    for (const task of active.values()) {
      if (
        task.caller.threadId !== threadId ||
        (credential !== undefined && task.caller.providerSessionId !== credential)
      )
        continue;
      if (
        provider &&
        (task.provider !== provider.id ||
          (provider.providerSessionId === task.session && canHoldTasks(provider)))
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
  const pendingForProviderThread = (thread: OrchestrationV2ProviderThread) =>
    active.values().some((task) => owns(task, thread));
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
            !canHoldTasks(expected)
          )
            return false;
          const before = expected.pendingBackgroundTasks ?? [];
          const after = overlay(expected).pendingBackgroundTasks ?? [];
          if (
            before.length === after.length &&
            before.every(
              (entry, index) =>
                entry.taskId === after[index]?.taskId &&
                entry.runId === after[index]?.runId &&
                entry.itemId === after[index]?.itemId,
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
      (effect, task) =>
        RcMap.get(publications, task.caller.threadId).pipe(
          Effect.flatMap((lock) => lock.withPermits(1)(effect)),
          Effect.scoped,
        ),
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
                canHoldTasks(p),
            );
          if (current && active.get(task.id) === task) {
            const outcome = failed ? "failed" : "completed";
            const summary = `Codemode ${task.id} ${outcome}`;
            const messageId = MessageId.make(`codemode:${task.session}:${task.id}`);
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`provider-continuation:${messageId}`),
              threadId,
              messageId,
              text: `${summary}:\n${text}`,
              notification: {
                source: { kind: "background_task" },
                sourceRunId: task.runId,
                outcome,
                summary: task.source
                  ? codemodeTaskLabel(codemodeOriginId(task.source.itemId), outcome, task.operation)
                  : summary,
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
        const token = request.headers["x-t3-codemode-owner"];
        if (body.status === "prepare") {
          const shell = yield* projections.getThreadShell(caller.threadId);
          if (
            !shell?.activeRunId ||
            shell.archivedAt !== null ||
            shell.deletedAt !== null ||
            !shell.activeProviderThreadId
          )
            return 409;
          const records = yield* projections.getThreadRecords(
            caller.threadId,
            ["runs", "providerThreads"],
            { runIds: [shell.activeRunId] },
          );
          const run = records.runs.find((r) => r.id === shell.activeRunId);
          const provider = records.providerThreads.find(
            (p) =>
              p.id === shell.activeProviderThreadId &&
              p.providerInstanceId === caller.providerInstanceId,
          );
          if (
            !run?.rootNodeId ||
            !["preparing", "starting", "running", "waiting"].includes(run.status) ||
            run.providerInstanceId !== caller.providerInstanceId ||
            !provider?.providerSessionId ||
            run.providerThreadId !== provider.id
          )
            return 409;
          const key = SecureRandom.uuidV4Unsafe();
          const time = DateTime.toEpochMillis(yield* DateTime.now);
          let count = 0;
          for (const [k, entry] of owners) {
            if (entry.expiresAt <= time) owners.delete(k);
            else if (entry.caller.threadId === caller.threadId) count++;
          }
          if (count >= 64) return 429;
          owners.set(key, {
            namespace: SecureRandom.uuidV4Unsafe(),
            id: body.taskId,
            caller,
            runId: run.id,
            nodeId: run.rootNodeId,
            provider: provider.id,
            session: provider.providerSessionId,
            expiresAt: time + body.timeoutMs,
          });
          return HttpServerResponse.empty({ status: 200, headers: { "x-t3-codemode-owner": key } });
        }
        if (body.status === "release") {
          if (!token) return 403;
          const owner = resolveOwner(
            token,
            invocation,
            DateTime.toEpochMillis(yield* DateTime.now),
          );
          const entry = owners.get(token);
          if (owner?.id === body.taskId && entry && !entry.task) {
            entry.releasedInline = true;
            owners.delete(token);
          }
          return 204;
        }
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
        if (provider?.providerSessionId == null || active.has(body.taskId)) return 409;
        const siblings = active
          .values()
          .filter((t) => t.caller.threadId === caller.threadId)
          .toArray();
        if (siblings.length >= 16) return 429;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const owner = token === undefined ? undefined : owners.get(token);
        if (
          token !== undefined &&
          (!owner ||
            owner.task ||
            owner.id !== body.taskId ||
            owner.runId !== shell.activeRunId ||
            owner.provider !== provider.id ||
            owner.session !== provider.providerSessionId ||
            !resolveOwner(token, invocation, now))
        )
          return 409;
        const task: Task = {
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
          Effect.sync(() => {
            active.set(task.id, task);
            if (owner) owner.task = task;
          }),
          () =>
            Effect.gen(function* () {
              if (token) owners.delete(token);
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
  const resultSession = (
    id: MessageId,
    message: Pick<
      OrchestrationV2ConversationMessage,
      "createdBy" | "creationSource" | "notification"
    >,
  ) => {
    if (
      message.notification?.source.kind !== "background_task" ||
      message.notification.sourceRunId === undefined ||
      (message.notification.outcome !== "completed" && message.notification.outcome !== "failed") ||
      message.createdBy !== "agent" ||
      message.creationSource !== "server" ||
      !id.startsWith("codemode:")
    )
      return;
    const end = id.lastIndexOf(":");
    if (end > "codemode:".length && isTaskId(id.slice(end + 1)))
      return id.slice("codemode:".length, end);
  };
  const restartResults = (
    {
      thread,
      providerThreads,
    }: Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads">,
    runs: readonly OrchestrationV2Run[],
    messages: readonly OrchestrationV2ConversationMessage[],
  ) => {
    const provider = providerThreads.find((row) => row.id === thread.activeProviderThreadId);
    if (
      !provider?.providerSessionId ||
      provider.providerInstanceId !== thread.providerInstanceId ||
      !canHoldTasks(provider)
    )
      return;
    const results = new Set(
      messages
        .filter((message) => resultSession(message.id, message) === provider.providerSessionId)
        .map((message) => message.id),
    );
    return new Set(
      runs
        .filter(
          (run) =>
            !run.queueHeld &&
            run.providerThreadId === provider.id &&
            run.providerInstanceId === provider.providerInstanceId &&
            results.has(run.userMessageId),
        )
        .map((run) => run.id),
    );
  };
  const hinted = new WeakMap<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  const withResultHint = (item: OrchestrationV2TurnItem): OrchestrationV2TurnItem => {
    if (
      item.type !== "notification" ||
      item.detail !== undefined ||
      item.detailTruncated ||
      !isCodemodeResultNotification(item)
    )
      return item;
    const existing = hinted.get(item);
    if (existing !== undefined) return existing;
    const result = { ...item, detailTruncated: true as const };
    hinted.set(item, result);
    return result;
  };
  const withRowResultHint = (row: OrchestrationV2ProjectedTurnItem) => {
    const item = withResultHint(row.item);
    return item === row.item ? row : { ...row, item };
  };
  const withResultHints = (projection: OrchestrationV2ThreadProjection) => ({
    ...projection,
    turnItems: projection.turnItems.map(withResultHint),
    visibleTurnItems: projection.visibleTurnItems.map(withRowResultHint),
  });
  const withStreamResultHints = (
    record: OrchestrationV2ThreadStreamItem,
  ): OrchestrationV2ThreadStreamItem => {
    if (record.kind === "snapshot")
      return { ...record, projection: withResultHints(record.projection) };
    if (record.kind !== "event" || record.event.type !== "turn-item.updated") return record;
    const payload = withResultHint(record.event.payload);
    return payload === record.event.payload
      ? record
      : { ...record, event: { ...record.event, payload } };
  };
  const resultMessageId = Option.liftThrowable((itemId: TurnItemId) => {
    const messageId = MessageId.make(decodeURIComponent(itemId.slice("turn-item:message:".length)));
    return derive.userTurnItem({ messageId }) === itemId ? messageId : undefined;
  });
  const withResultDetail = Effect.fn("CodemodeTasks.withResultDetail")(function* (
    input: OrchestrationV2GetTurnItemInput,
    result: OrchestrationV2GetTurnItemResult,
    threads: Pick<ThreadManagementServiceShape, "getMessagesById">,
  ) {
    const { item } = result;
    if (
      item?.type !== "notification" ||
      item.detail !== undefined ||
      !isCodemodeResultNotification(item)
    )
      return result;
    const id = Option.getOrUndefined(resultMessageId(item.id));
    if (id === undefined || item.threadId !== input.threadId || item.id !== input.itemId)
      return { item: null };
    const message = (yield* threads.getMessagesById(input.threadId, [id])).get(id);
    if (
      message?.threadId !== input.threadId ||
      message.role !== "user" ||
      message.runId !== item.runId ||
      message.notification === undefined ||
      message.notification.sourceRunId !== item.sourceRunId ||
      message.notification.outcome !== item.outcome ||
      resultSession(id, message) === undefined
    )
      return { item: null };
    const prefix = `Codemode ${id.slice(id.lastIndexOf(":") + 1)} ${message.notification.outcome}:\n`;
    const detail = message.text.startsWith(prefix)
      ? message.text.slice(prefix.length)
      : message.text;
    return { item: projectTurnItemForDetail({ ...item, detail }) };
  });
  const unreadResults = Effect.fn("CodemodeTasks.unreadResults")(function* (
    threadId: ThreadId,
    pending: ReadonlyArray<OrchestrationV2TurnItem>,
    projections: Services["projections"],
    ids: Services["ids"],
  ) {
    const results = new Map<TurnItemId, OrchestrationV2ConversationMessage>();
    const runIds = pending.flatMap((item) =>
      item.type === "notification" && item.source.kind === "background_task" && item.runId !== null
        ? [item.runId]
        : [],
    );
    if (runIds.length === 0) return results;
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: [...new Set(runIds)],
      messageRoles: ["user"],
    });
    for (const message of messages) {
      if (resultSession(message.id, message) !== undefined) {
        results.set(ids.derive.userTurnItem({ messageId: message.id }), message);
      }
    }
    return results;
  });
  const batchQueuedResults = (
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
    first: OrchestrationV2Run,
  ) => {
    if (!first.userMessageId.startsWith("codemode:") || first.queueHeld) return;
    const messages = new Map(projection.messages.map((message) => [message.id, message]));
    const head = messages.get(first.userMessageId);
    if (head?.notification === undefined) return;
    const session = resultSession(head.id, head);
    if (session === undefined) return;
    const [next, ...rest] = queuedRunsInDeliveryOrder(projection);
    if (next?.id !== first.id) return;
    const absorbed: OrchestrationV2Run[] = [];
    const parts = [head.text];
    let length = expandAssistantCitationsForProvider(head.text).length;
    const results = [head];
    for (const run of rest) {
      const message = messages.get(run.userMessageId);
      if (
        run.queueHeld ||
        run.providerThreadId !== first.providerThreadId ||
        !modelSelectionsEqual(run.modelSelection, first.modelSelection) ||
        message?.notification === undefined ||
        resultSession(message.id, message) !== session ||
        message.notification.sourceRunId !== head.notification.sourceRunId ||
        message.followsThreadSelection !== head.followsThreadSelection
      )
        break;
      parts.push(message.text);
      length =
        collectAssistantCitations(message.text).length === 0
          ? length + 2 + message.text.length
          : expandAssistantCitationsForProvider(parts.join("\n\n")).length;
      if (length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
        parts.pop();
        break;
      }
      results.push(message);
      absorbed.push(run);
    }
    if (!absorbed.length) return;
    const codemodeResults = results.flatMap(
      ({ id, notification }) =>
        notification?.codemodeResults ?? [
          {
            taskId: id.slice(id.lastIndexOf(":") + 1),
            outcome:
              notification?.outcome === "failed" ? ("failed" as const) : ("completed" as const),
          },
        ],
    );
    const failures = codemodeResults.filter(({ outcome }) => outcome === "failed").length;
    const message: OrchestrationV2ConversationMessage = {
      ...head,
      text: parts.join("\n\n"),
      notification: {
        ...head.notification,
        outcome: failures ? "failed" : "completed",
        codemodeResults,
        summary: `Codemode: ${codemodeResults.length} results (${failures} failed)`,
      },
    };
    return { message, absorbed };
  };
  return {
    resolveOwner,
    sessionLeases,
    recordLaunch,
    overlay,
    hasProviderTasks,
    pending,
    pendingForProviderThread,
    pendingForSession,
    stop,
    stopTask,
    bind,
    resultSession,
    restartResults,
    withResultDetail,
    withResultHints,
    withStreamResultHints,
    withRowResultHint,
    unreadResults,
    batchQueuedResults,
  };
});
