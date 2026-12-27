import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendInput,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { runOutcome } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { forkParked } from "../serverActivation.ts";

export class CompletionWatch extends Context.Service<
  CompletionWatch,
  {
    readonly registerLaunch: (input: {
      readonly callerId: ThreadId;
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly runId: RunId;
      readonly link: string | undefined;
      readonly environmentId?: EnvironmentId | undefined;
      readonly clientRequestId?: string | undefined;
    }) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly registerSend: (input: {
      readonly scope: McpInvocationContext.McpInvocationScope;
      readonly request: Pick<
        OrchestratorMcpThreadSendInput,
        "notifyOnCompletion" | "clientRequestId"
      >;
      readonly sent: OrchestratorMcpThreadSendResult;
      readonly environmentId?: EnvironmentId | undefined;
    }) => Effect.Effect<void, OrchestratorMcpFailure>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/fork/CompletionWatch") {}

export class CompletionWatchTiming extends Context.Reference<{
  readonly sweepMs: number;
  readonly localSliceMs: number;
  readonly remoteSliceMs: number;
  readonly retryMs: (failures: number) => Effect.Effect<number>;
}>("t3/fork/CompletionWatchTiming", {
  defaultValue: () => ({
    sweepMs: 30_000,
    localSliceMs: 30_000,
    remoteSliceMs: 45_000,
    retryMs: (failures) => Random.nextIntBetween(1_000, Math.min(60_000, 2_000 * 2 ** failures)),
  }),
}) {}

const day = 86_400_000;
interface Registration {
  readonly kind: "launch" | "send";
  readonly callerId: ThreadId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly targetId: ThreadId;
  readonly operationId: RunId | MessageId;
  readonly runId: RunId;
  readonly targetProjectId: ProjectId | null;
  readonly link: string | null;
}
interface Watch extends Registration {
  readonly expiresAt: number;
  readonly failures: number;
}

const key = (w: Watch) =>
  JSON.stringify([w.kind, w.callerId, w.targetEnvironmentId, w.targetId, w.operationId]);

class Drop extends Schema.TaggedError<Drop>()("CompletionWatchDrop", { reason: Schema.String }) {}
class Retry extends Schema.TaggedError<Retry>()("CompletionWatchRetry", {
  reason: Schema.String,
}) {}
const isDrop = Schema.is(Drop);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);

function dropReason(error: unknown, watch: Watch, depth = 0): string | undefined {
  if (isDrop(error)) return error.reason;
  if (isMcpFailure(error)) {
    switch (error.code) {
      case "thread_not_found":
      case "run_not_found":
      case "capability_denied":
        return error.code;
    }
  }
  if (Predicate.isTagged(error, "ThreadManagementRunNotFoundError")) return "run_not_found";
  if (Predicate.isTagged(error, "ThreadManagementThreadNotFoundError")) return "thread_not_found";
  if (Predicate.isTagged(error, "OrchestratorCommandPreviouslyRejectedError"))
    return "command_previously_rejected";
  if (Predicate.isTagged(error, "OrchestratorCommandIdConflictError")) return "command_id_conflict";
  if (
    Predicate.isTagged(error, "ProjectionStoreThreadNotFoundError") ||
    Predicate.isTagged(error, "OrchestratorThreadNotFoundError")
  ) {
    if (!Predicate.hasProperty(error, "threadId") || error.threadId === watch.callerId)
      return "caller_deleted";
    if (error.threadId === watch.targetId) return "thread_not_found";
  }
  if (depth < 5 && Predicate.hasProperty(error, "cause")) {
    if (error.cause === `Thread ${watch.callerId} is archived.`) return "caller_archived";
    if (error.cause === `Thread ${watch.callerId} is deleted.`) return "caller_deleted";
    return dropReason(error.cause, watch, depth + 1);
  }
}

const registrationError =
  (kind: Registration["kind"], clientRequestId: string | undefined) => (cause: unknown) =>
    Effect.logWarning("Could not register completion watch", { kind, cause }).pipe(
      Effect.andThen(
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: `The ${kind} already succeeded, but its completion notice could not be registered. ${clientRequestId === undefined ? "Read the thread with t3_thread_read instead of retrying." : "Retry with the same clientRequestId."}`,
          }),
        ),
      ),
    );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const hereId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const timing = yield* CompletionWatchTiming;
  const wake = yield* Queue.dropping<void>(1);
  const signal = Queue.offer(wake, undefined).pipe(Effect.asVoid);

  const register = Effect.fn("CompletionWatch.register")(function* (w: Registration) {
    const now = yield* Clock.currentTimeMillis;
    yield* sql`INSERT INTO fork_completion_watches (
      kind, caller_id, target_environment_id, target_id, operation_id, run_id,
      target_project_id, link, state, created_at, expires_at, next_attempt_at
    ) VALUES (
      ${w.kind}, ${w.callerId}, ${w.targetEnvironmentId}, ${w.targetId}, ${w.operationId}, ${w.runId},
      ${w.targetProjectId}, ${w.link}, 'pending', ${now}, ${now + 7 * day}, ${now}
    ) ON CONFLICT DO NOTHING`;
    yield* signal;
  });

  const registerLaunch: CompletionWatch["Service"]["registerLaunch"] = (input) => {
    const targetEnvironmentId = input.environmentId ?? hereId;
    if (targetEnvironmentId === hereId && input.threadId === input.callerId) return Effect.void;
    return register({
      kind: "launch",
      callerId: input.callerId,
      targetEnvironmentId,
      targetId: input.threadId,
      operationId: input.runId,
      runId: input.runId,
      targetProjectId: input.environmentId === undefined ? input.projectId : null,
      link: input.link ?? null,
    }).pipe(Effect.catch(registrationError("launch", input.clientRequestId)));
  };

  const registerSend: CompletionWatch["Service"]["registerSend"] = Effect.fn(
    "CompletionWatch.registerSend",
  )(
    function* ({ scope, request, sent, environmentId }) {
      if (request.notifyOnCompletion !== true || scope.thread === undefined) return;
      const callerId = scope.thread.threadId;
      const targetEnvironmentId = environmentId ?? hereId;
      if (targetEnvironmentId === hereId && sent.threadId === callerId) return;
      let targetProjectId: ProjectId | null = null;
      if (environmentId === undefined) {
        const { thread, runs } = yield* threads.getThreadRecords(sent.threadId, ["runs"], {
          runIds: [sent.runId],
        });
        targetProjectId = thread.projectId;
        if (
          thread.lineage.parentThreadId === callerId &&
          thread.lineage.relationshipToParent === "subagent"
        ) {
          const run = runs.find((candidate) => candidate.id === sent.runId);
          const taskId =
            run?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          if (taskId !== undefined) {
            const { subagents } = yield* threads.getThreadRecords(callerId, ["subagents"], {
              subagentIds: [taskId],
            });
            if (
              subagents.some(
                (task) =>
                  task.id === taskId &&
                  task.origin === "app_owned" &&
                  task.childThreadId === sent.threadId &&
                  task.completionDelivery?.state !== "disposed" &&
                  (run?.delegatedTaskId !== undefined || task.result === null),
              )
            )
              return;
          }
        }
      } else {
        if (sent.taskId !== undefined) return;
        const { subagents } = yield* threads.getThreadRecords(callerId, ["subagents"]);
        if (
          subagents.some(
            (task) =>
              task.origin === "app_owned" &&
              task.completionDelivery?.state !== "disposed" &&
              task.remoteChild?.environmentId === environmentId &&
              task.remoteChild.threadId === sent.threadId &&
              (task.remoteChild.runId === sent.runId ||
                (task.result === null &&
                  (sent.delivery === "steered" || sent.delivery === "restarted"))),
          )
        )
          return;
      }
      yield* register({
        kind: "send",
        callerId,
        targetEnvironmentId,
        targetId: sent.threadId,
        operationId: sent.messageId,
        runId: sent.runId,
        targetProjectId,
        link: sent.link ?? null,
      });
    },
    (effect, { request }) =>
      effect.pipe(Effect.catch(registrationError("send", request.clientRequestId))),
  );

  const callerShell = Effect.fn("CompletionWatch.callerShell")(function* (watch: Watch) {
    const caller = yield* threads.getThreadShell(watch.callerId);
    if (caller === null || caller.deletedAt !== null)
      return yield* new Drop({ reason: "caller_deleted" });
    if (caller.archivedAt !== null) return yield* new Drop({ reason: "caller_archived" });
    return caller;
  });

  const pending = (w: Watch) => sql`kind = ${w.kind} AND caller_id = ${w.callerId}
    AND target_environment_id = ${w.targetEnvironmentId} AND target_id = ${w.targetId}
    AND operation_id = ${w.operationId} AND state = 'pending'`;

  const followMovedSendRun = Effect.fn("CompletionWatch.followMovedSendRun")(function* (
    watch: Watch,
    afterTerminal: boolean,
  ) {
    if (watch.kind !== "send") return false;
    const messageId = watch.operationId as MessageId;
    const { messages, turnItems } = yield* threads.getThreadRecords(
      watch.targetId,
      afterTerminal ? ["messages", "turnItems"] : ["messages"],
      {
        messageIds: [messageId],
        ...(afterTerminal ? { firstUserMessageItemForMessageId: messageId } : {}),
      },
    );
    const movedRunId = messages[0]?.runId;
    if (movedRunId != null && movedRunId !== watch.runId) {
      yield* sql`UPDATE fork_completion_watches SET run_id = ${movedRunId}, failures = 0, next_attempt_at = ${yield* Clock.currentTimeMillis} WHERE ${pending(watch)}`;
      return true;
    }
    if (
      afterTerminal &&
      turnItems.some(
        (item) =>
          item.type === "user_message" &&
          item.messageId === messageId &&
          item.runId === watch.runId &&
          item.status === "pending" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer"),
      )
    ) {
      return yield* new Retry({ reason: "Waiting for unread steer follow-up" });
    }
    return false;
  });

  const wait = Effect.fn("CompletionWatch.wait")(function* (
    watch: Watch,
    environmentId: EnvironmentId | undefined,
  ) {
    const input = { threadId: watch.targetId, runId: watch.runId, untilDelegatedWorkSettled: true };
    if (environmentId === undefined) {
      if (yield* followMovedSendRun(watch, false)) return;
      const projectId =
        watch.targetProjectId ?? (yield* threads.getThreadShell(watch.targetId))?.projectId;
      if (projectId === undefined) return yield* new Drop({ reason: "thread_not_found" });
      const result = yield* threads.waitForThread({
        ...input,
        projectId,
        timeoutMs: timing.localSliceMs,
      });
      if (result.timedOut) return;
      if (yield* followMovedSendRun(watch, true)) return;
      const run = result.resultRun ?? result.run;
      if (run === null) return yield* new Retry({ reason: "Wait returned no run" });
      return runOutcome(run);
    }
    const caller = yield* callerShell(watch);
    if (Option.isNone(forwarding))
      return yield* new Retry({ reason: "Peer forwarding unavailable" });
    const result = yield* forwarding.value.waitForThread(
      {
        environmentId: hereId,
        requestNamespace: `completion-watch:${watch.callerId}`,
        thread: {
          threadId: watch.callerId,
          providerSessionId: `completion-watch:${watch.targetId}`,
          providerInstanceId: caller.modelSelection.instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      },
      environmentId,
      { ...input, timeoutMs: timing.remoteSliceMs },
    );
    return result.timedOut ? undefined : (result.resultRun?.status ?? result.status);
  });

  const attempt = Effect.fn("CompletionWatch.attempt")(function* (watch: Watch) {
    if ((yield* Clock.currentTimeMillis) >= watch.expiresAt)
      return yield* new Drop({ reason: "expired" });
    const environmentId =
      watch.targetEnvironmentId === hereId ? undefined : watch.targetEnvironmentId;
    const status = yield* wait(watch, environmentId);
    const now = yield* Clock.currentTimeMillis;
    if (now >= watch.expiresAt) return yield* new Drop({ reason: "expired" });
    if (status === undefined) {
      yield* sql`UPDATE fork_completion_watches SET next_attempt_at = ${now} WHERE ${pending(watch)}`;
      return;
    }
    yield* callerShell(watch);
    const launch = watch.kind === "launch";
    const noticeId = launch
      ? `launch-notice:${environmentId ?? "here"}:${watch.targetId}:${watch.runId}`
      : `send-notice:${bytesToHex(sha256(utf8ToBytes(key(watch))).subarray(0, 16))}`;
    const where = environmentId === undefined ? "" : ` environmentId ${environmentId}`;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${noticeId}`),
      threadId: watch.callerId,
      messageId: MessageId.make(`message:${noticeId}`),
      text: `The thread you ${launch ? "launched" : "messaged"}, ${watch.link ?? watch.targetId}, ended: ${status}. Read it with t3_thread_read threadId ${watch.targetId}${where}.`,
      notification: {
        source: { kind: "system", launchedThreadId: watch.targetId },
        threads: [
          { threadId: watch.targetId, ...(environmentId === undefined ? {} : { environmentId }) },
        ],
        outcome:
          status === "completed" || status === "failed"
            ? status
            : status === "cancelled" || status === "interrupted"
              ? "cancelled"
              : "unknown",
        summary: `${launch ? "Launched" : "Messaged"} thread ${status}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    yield* sql`UPDATE fork_completion_watches SET state = 'delivered', finished_at = ${yield* Clock.currentTimeMillis} WHERE ${pending(watch)}`;
  });

  const runSlice = (watch: Watch) =>
    attempt(watch).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const reason = now >= watch.expiresAt ? "expired" : dropReason(error, watch);
          if (reason !== undefined) {
            yield* sql`UPDATE fork_completion_watches SET state = 'dropped', reason = ${reason}, finished_at = ${now} WHERE ${pending(watch)}`;
            yield* Effect.logWarning("Dropped completion watch", { key: key(watch), reason });
            return;
          }
          const next = Math.min(watch.expiresAt, now + (yield* timing.retryMs(watch.failures)));
          yield* sql`UPDATE fork_completion_watches SET failures = failures + 1, next_attempt_at = ${next} WHERE ${pending(watch)}`;
          yield* Effect.logWarning("Retrying completion watch", { key: key(watch), error, next });
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Completion watch failed", { cause }).pipe(
          Effect.andThen(Effect.sleep(1000)),
        ),
      ),
    );

  const singleReactor = yield* Semaphore.make(1);
  const reactor = Effect.gen(function* () {
    const pools = [
      { filter: sql`target_environment_id = ${hereId}`, limit: 16, active: new Set<string>() },
      { filter: sql`target_environment_id <> ${hereId}`, limit: 8, active: new Set<string>() },
    ];
    let sweepAt = 0;
    const scan = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (now >= sweepAt) {
        yield* sql`DELETE FROM fork_completion_watches WHERE state <> 'pending' AND finished_at <= ${now - 30 * day}`;
        sweepAt = now + timing.sweepMs;
      }
      for (const { active, filter, limit } of pools) {
        if (active.size >= limit) continue;
        const busy = new Set(active);
        const due =
          yield* sql<Watch>`SELECT kind, caller_id AS callerId, target_environment_id AS targetEnvironmentId,
          target_id AS targetId, operation_id AS operationId, run_id AS runId, target_project_id AS targetProjectId,
          link, expires_at AS expiresAt, failures FROM fork_completion_watches
          WHERE state = 'pending' AND next_attempt_at <= ${now} AND ${filter}
          ORDER BY next_attempt_at LIMIT ${limit}`;
        for (const watch of due) {
          if (active.size >= limit) break;
          const id = key(watch);
          if (busy.has(id)) continue;
          active.add(id);
          yield* runSlice(watch).pipe(
            Effect.ensuring(Effect.sync(() => active.delete(id)).pipe(Effect.andThen(signal))),
            Effect.forkChild,
          );
        }
      }
      const [next] = yield* sql<{
        at: number | null;
      }>`SELECT MIN(next_attempt_at) AS at FROM fork_completion_watches
        WHERE state = 'pending' AND next_attempt_at > ${now}`;
      return Math.min(sweepAt, next?.at ?? sweepAt) - (yield* Clock.currentTimeMillis);
    });
    while (true) {
      const delay = yield* scan.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Completion watch scan failed", { cause }).pipe(Effect.as(1000)),
        ),
      );
      if (delay > 0) yield* Queue.take(wake).pipe(Effect.timeoutOption(delay));
    }
  });
  return CompletionWatch.of({
    registerLaunch,
    registerSend,
    start: Effect.fn("CompletionWatch.start")(() =>
      forkParked(singleReactor.withPermitsIfAvailable(1)(reactor)),
    ),
  });
});

export const layer = Layer.effect(CompletionWatch, make);
export const noop = Layer.succeed(CompletionWatch, {
  registerLaunch: Effect.fn("CompletionWatch.registerLaunch")(() => Effect.void),
  registerSend: Effect.fn("CompletionWatch.registerSend")(() => Effect.void),
  start: Effect.fn("CompletionWatch.start")(() => Effect.void),
});
