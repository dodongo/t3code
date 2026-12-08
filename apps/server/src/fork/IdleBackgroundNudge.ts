import {
  CommandId,
  isDelegatedAppThread,
  isListedThreadLineage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ForkRefusal, type ForkHooks } from "./ForkHooks.ts";
import type { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ServerSettingsService } from "../serverSettings.ts";

const messagePrefix = "message:idle-background-nudge:";
const queueRefusal = "Idle checks cannot queue behind an active run.";

export const beforeQueuedDelivery: ForkHooks["Service"]["beforeQueuedDelivery"] = ({ messageId }) =>
  messageId.startsWith(messagePrefix)
    ? Effect.fail(new ForkRefusal({ message: queueRefusal }))
    : Effect.void;

const relevantEvents = new Set<OrchestrationV2DomainEvent["type"]>([
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  "thread.snoozed",
  "thread.pinned",
  "thread.unsnoozed",
  "thread.metadata-updated",
  "thread.provider-switched",
  "thread.pull-request-link-updated",
  "thread.pull-request-synced",
  "run.created",
  "run.updated",
  "run.background-work-cancelled",
  "subagent.updated",
  "provider-thread.updated",
  "runtime-request.updated",
]);

const codemodeSession = /^[\w.-]+$/;
const decodeRunning = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeHistory = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Array(Schema.Number))),
);

const duration = (ms: number) =>
  ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`;

/** One line naming the commands codemode runs for the session that its slow-command log already holds. */
const slowCommandsLine = Effect.fn("IdleBackgroundNudge.slowCommandsLine")(function* (
  session: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const readState = (path: string) =>
    fileSystem.readFileString(path).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
  const env = yield* HostProcess.Environment;
  const state = env.XDG_STATE_HOME || join(yield* HostProcess.HomeDirectory, ".local/state");
  const running = yield* readState(join(state, "codemode/running", `${session}.json`));
  if (running === undefined) return "";
  const labels = new Set(yield* decodeRunning(running));
  const logged = yield* readState(join(state, "codemode/slow-commands.json"));
  if (logged === undefined) return "";
  const history = yield* decodeHistory(logged);
  const entries = [...labels].flatMap((label) => {
    const runs = history[label];
    if (runs === undefined || runs.length === 0) return [];
    const [fastest, slowest] = [duration(Math.min(...runs)), duration(Math.max(...runs))];
    return [`\`${label}\` ${fastest === slowest ? fastest : `${fastest}-${slowest}`}`];
  });
  return entries.length === 0 ? "" : ` Past runs: ${entries.join(", ")}.`;
});

const clip = (text: string) => {
  const line = text.trim().split("\n", 1)[0]!.trim();
  return line.length > 50 ? `${line.slice(0, 49)}…` : line;
};

const runningSummary = (
  tasks: ReadonlyArray<Pick<OrchestrationV2PendingBackgroundTask, "kind" | "description">>,
) => {
  const named = tasks.flatMap(({ kind, description }) =>
    (kind === "subagent" || kind === "monitor") && description !== undefined
      ? [kind === "subagent" ? `subagent (${clip(description)})` : clip(description)]
      : [],
  );
  const unnamed = tasks.length - named.length;
  return [unnamed === 0 ? [] : [unnamed === 1 ? "1 task" : `${unnamed} tasks`], named]
    .flat()
    .join(", ");
};

type IdleStretch = { readonly runId: RunId; readonly seconds: number };

const defaultInstructionText =
  "Treat this check as a message from the user. Answer any user message you have not answered yet. Then do any work that doesn't wait on a running task. While a child runs, work with it: read what it changed since you last looked, check that against the user's words, and send it what you find, or tell it which part of its work you take and do that part. Ask the user anything you need. Reply only \"…\" when no child changed anything since you last looked and you have no other work.";

type Reaction = { readonly threadId: ThreadId; readonly elapsed?: IdleStretch };

const wakesAgent = ({ kind, awaited }: OrchestrationV2PendingBackgroundTask) =>
  backgroundWorkHoldsCompletion([{ kind, awaited }]);

export const run = Effect.fn("IdleBackgroundNudge.run")(function* (
  engine: Pick<OrchestratorV2["Service"], "dispatch" | "streamDomainEvents">,
  projections: Pick<
    ProjectionStoreV2["Service"],
    "getShellSnapshot" | "getThreadShell" | "getRun" | "getThreadRecords"
  >,
  getSettings: ServerSettingsService["Service"]["getSettings"],
) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const timers = yield* FiberMap.make<ThreadId>();
      const reactions = yield* Queue.unbounded<Reaction>();
      const stretches = new Map<ThreadId, IdleStretch>();
      const repeats = new Map<ThreadId, number>();

      yield* engine.streamDomainEvents.pipe(
        Stream.filter((event) => {
          if (event.type === "message.updated") {
            return event.payload.role === "user" && event.payload.createdBy === "user";
          }
          if (event.type === "turn-item.updated") {
            return (
              event.payload.type === "command_execution" ||
              event.payload.type === "dynamic_tool" ||
              event.payload.type === "subagent" ||
              event.payload.type === "secret_request" ||
              event.payload.type === "link_request" ||
              event.payload.type === "run_interrupt_request"
            );
          }
          return relevantEvents.has(event.type);
        }),
        Stream.runForEach(({ threadId }) => Queue.offer(reactions, { threadId })),
        Effect.catchCause((cause) =>
          Effect.logError("Idle background nudge event stream failed", { cause }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* projections.getShellSnapshot().pipe(
        Effect.flatMap(({ threads }) =>
          Queue.offerAll(
            reactions,
            threads
              .filter((thread) => (thread.pendingBackgroundTasks ?? []).some(wakesAgent))
              .map(({ id }) => ({ threadId: id })),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Idle background nudge startup scan failed", { cause }),
        ),
      );

      const candidate = Effect.fn("IdleBackgroundNudge.candidate")(function* (threadId: ThreadId) {
        const thread = yield* projections.getThreadShell(threadId);
        const now = yield* DateTime.now;
        if (
          thread === null ||
          isDelegatedAppThread(thread) ||
          !isListedThreadLineage(thread.lineage) ||
          thread.workflowRun !== undefined ||
          thread.archivedAt !== null ||
          thread.deletedAt !== null ||
          (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now)) ||
          thread.settledOverride === "settled" ||
          thread.activeRunId !== null ||
          thread.activityRunStatus === "waiting" ||
          thread.pendingRuntimeRequest !== null ||
          thread.latestRunStopRequested === true ||
          thread.latestRunId === null ||
          thread.latestRunCompletedAt == null ||
          (thread.latestUserAuthoredMessageAt != null &&
            DateTime.toEpochMillis(thread.latestUserAuthoredMessageAt) >
              DateTime.toEpochMillis(thread.latestRunCompletedAt))
        )
          return;
        const tasks = (thread.pendingBackgroundTasks ?? []).filter(wakesAgent);
        if (tasks.length === 0) return;
        const latest = yield* projections.getRun(threadId, thread.latestRunId);
        if (
          latest === undefined ||
          latest.completedAt === null ||
          latest.startedAt === null ||
          latest.status !== "completed"
        )
          return;
        return { runId: latest.id, tasks, repeat: latest.userMessageId.startsWith(messagePrefix) };
      });

      const activeSession = Effect.fn("IdleBackgroundNudge.activeSession")(function* (
        threadId: ThreadId,
      ) {
        const { thread, providerThreads } = yield* projections.getThreadRecords(threadId, [
          "providerThreads",
        ]);
        const nativeId = providerThreads.find(({ id }) => id === thread.activeProviderThreadId)
          ?.nativeThreadRef?.nativeId;
        return nativeId != null && codemodeSession.test(nativeId) ? nativeId : undefined;
      });

      return yield* Effect.forever(
        Queue.take(reactions).pipe(
          Effect.flatMap(({ threadId, elapsed }) =>
            Effect.gen(function* () {
              const stretch = stretches.get(threadId);
              if (elapsed !== undefined && elapsed !== stretch) return;
              const current = yield* candidate(threadId);
              if (current?.runId !== stretch?.runId) {
                stretches.delete(threadId);
                yield* FiberMap.remove(timers, threadId);
                if (current !== undefined) {
                  const repeat = current.repeat ? (repeats.get(threadId) ?? 0) + 1 : 0;
                  repeats.set(threadId, repeat);
                  const { idleCheck } = (yield* getSettings).delegation;
                  const firstDelaySeconds = idleCheck?.firstDelaySeconds ?? 10;
                  const seconds =
                    repeat === 0
                      ? firstDelaySeconds
                      : Math.min(
                          firstDelaySeconds * 2 ** repeat,
                          Math.max(firstDelaySeconds, idleCheck?.maxGapSeconds ?? 300),
                        );
                  const next = { runId: current.runId, seconds };
                  stretches.set(threadId, next);
                  yield* FiberMap.run(
                    timers,
                    threadId,
                    Effect.sleep(Duration.seconds(next.seconds)).pipe(
                      Effect.andThen(Queue.offer(reactions, { threadId, elapsed: next })),
                    ),
                  );
                }
                return;
              }
              if (elapsed === undefined || current === undefined || stretch === undefined) return;
              const session = yield* activeSession(threadId);
              const slow =
                session === undefined
                  ? ""
                  : yield* slowCommandsLine(session).pipe(
                      Effect.catchCause((cause) =>
                        Effect.as(
                          Effect.logWarning("Idle background nudge could not read slow commands", {
                            threadId,
                            cause,
                          }),
                          "",
                        ),
                      ),
                    );
              const { idleCheck } = (yield* getSettings).delegation;
              const text = `Idle ${duration(stretch.seconds * 1000)}, running: ${runningSummary(current.tasks)}.${slow} ${idleCheck?.instructionText ?? defaultInstructionText}`;
              yield* engine
                .dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make(
                    `server:idle-background-nudge:${threadId}:${current.runId}`,
                  ),
                  messageId: MessageId.make(`${messagePrefix}${current.runId}`),
                  threadId,
                  text,
                  notification: {
                    source: { kind: "system" },
                    outcome: "updated",
                    summary: "Idle check",
                    detail: text,
                  },
                  attachments: [],
                  dispatchMode: { type: "queue_after_active" },
                  createdBy: "agent",
                  creationSource: "server",
                })
                .pipe(
                  Effect.catchTags({
                    OrchestratorCommandRejectedError: (error) =>
                      error.retryableRefusal === queueRefusal ? Effect.void : Effect.fail(error),
                  }),
                );
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Idle background nudge reaction failed", { threadId, cause }),
              ),
            ),
          ),
        ),
      );
    }),
  );
});
