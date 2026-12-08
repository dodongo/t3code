import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { run } from "./IdleBackgroundNudge.ts";

const threadId = ThreadId.make("main");
const instanceId = ProviderInstanceId.make("pi");
const providerThreadId = ProviderThreadId.make("provider-thread");
const providerSessionId = ProviderSessionId.make("session");
const modelSelection = { instanceId, model: "test-model" };
const nodeId = NodeId.make("root");
const epoch = DateTime.makeUnsafe(0);
const firstRun: OrchestrationV2Run = {
  id: RunId.make("first-run"),
  threadId,
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId,
  userMessageId: MessageId.make("first-message"),
  rootNodeId: nodeId,
  activeAttemptId: null,
  status: "completed",
  requestedAt: epoch,
  startedAt: epoch,
  completedAt: epoch,
  checkpointId: null,
  contextHandoffId: null,
};

type Scenario =
  | "background_task"
  | "detached"
  | "subagent"
  | "delegated"
  | "side chat"
  | "workflow step"
  | "workflow origin"
  | "interrupted"
  | "failed"
  | "pinned"
  | "snoozed"
  | "snooze ended"
  | "command"
  | "monitor"
  | "user message"
  | "stop requested"
  | "new run"
  | "long first delay"
  | "live policy"
  | "own run"
  | "user_input"
  | "approval"
  | "archive"
  | "work ends"
  | "work resumes"
  | "slow command"
  | "unreadable slow commands"
  | "no slow history";

it.effect.each([
  "background_task",
  "detached",
  "subagent",
  "delegated",
  "side chat",
  "workflow step",
  "workflow origin",
  "interrupted",
  "failed",
  "pinned",
  "snoozed",
  "snooze ended",
  "command",
  "monitor",
  "user message",
  "stop requested",
  "new run",
  "long first delay",
  "live policy",
  "own run",
  "user_input",
  "approval",
  "archive",
  "work ends",
  "work resumes",
  "slow command",
  "unreadable slow commands",
  "no slow history",
] satisfies Scenario[])("run: %s", (scenario) => {
  const codemode = scenario.includes("slow");
  const files = new Map<string, string>(
    codemode
      ? [
          [
            "/state/codemode/running/s1.json",
            scenario === "unreadable slow commands"
              ? "{"
              : '["/r make","/r lint","/r make","/r test"]',
          ],
          ...(scenario === "no slow history"
            ? []
            : ([
                [
                  "/state/codemode/slow-commands.json",
                  '{"/r make":[65000,180000],"/r lint":[],"/r test":[90000]}',
                ],
              ] as const)),
        ]
      : [],
  );
  return Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const sent: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
    let eventNumber = 0;
    const base = (occurredAt = epoch) => ({
      threadId,
      id: EventId.make(`event:${++eventNumber}`),
      occurredAt,
    });
    const publish = (event: OrchestrationV2DomainEvent) =>
      projections.apply(event).pipe(Effect.andThen(Queue.offer(events, event)));
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Main thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage:
        scenario === "delegated"
          ? {
              parentThreadId: ThreadId.make("parent"),
              rootThreadId: ThreadId.make("parent"),
              relationshipToParent: "subagent",
            }
          : {
              parentThreadId: null,
              rootThreadId: threadId,
              relationshipToParent: null,
              ...(scenario === "side chat" ? { sideChat: true } : {}),
              ...(scenario === "workflow step" ? { workflowStep: true } : {}),
            },
      ...(scenario === "workflow origin"
        ? {
            workflowRun: {
              environmentId: EnvironmentId.make("environment"),
              runId: "workflow-run",
              workflow: "build",
              step: "test",
            },
          }
        : {}),
      forkedFrom: null,
      createdAt: epoch,
      updatedAt: epoch,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...(scenario === "snoozed" || scenario === "pinned"
        ? { snoozedUntil: DateTime.makeUnsafe(3_600_000) }
        : scenario === "snooze ended"
          ? { snoozedUntil: epoch }
          : {}),
    };
    const codemodeTasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"] = codemode
      ? [
          { taskId: "script", kind: "background_task" },
          {
            taskId: "review",
            kind: "subagent",
            description: `${"R".repeat(60)}\nmore`,
          },
          { taskId: "unnamed", kind: "subagent" },
          {
            taskId: "pull-request",
            kind: "monitor",
            awaited: true,
            description: "Watching pull request #42",
          },
        ]
      : [];
    const providerThread: OrchestrationV2ProviderThread = {
      id: providerThreadId,
      driver: ProviderDriverKind.make("pi"),
      providerInstanceId: instanceId,
      providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: codemode
        ? { driver: ProviderDriverKind.make("pi"), nativeId: "s1", strength: "strong" }
        : null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: epoch,
      updatedAt: epoch,
      pendingBackgroundTasks: [
        {
          taskId: "build",
          description: "Build project",
          kind:
            scenario === "command" || scenario === "monitor" || scenario === "subagent"
              ? scenario
              : "background_task",
          ...(scenario === "detached" ? { detached: true as const } : {}),
        },
        { taskId: "watch", kind: "monitor" },
        ...codemodeTasks,
      ],
    };
    yield* projections.apply({ ...base(), type: "thread.created", payload: thread });
    yield* projections.apply({
      ...base(),
      type: "provider-thread.updated",
      payload: providerThread,
    });
    yield* projections.apply({
      ...base(),
      type: "run.created",
      payload: {
        ...firstRun,
        status: scenario === "interrupted" || scenario === "failed" ? scenario : firstRun.status,
      },
    });

    const settings = yield* ServerSettingsService;
    const { delegation } = yield* settings.getSettings;
    if (scenario === "live policy" || scenario === "long first delay") {
      yield* settings.updateSettings({
        delegation: {
          ...delegation,
          idleCheck: { firstDelaySeconds: scenario === "long first delay" ? 600 : 6 },
        },
      });
    }
    yield* run(
      {
        streamDomainEvents: Stream.fromQueue(events),
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type !== "message.dispatch")
              throw new Error(`Unexpected command: ${command.type}`);
            sent.push(command);
            return { sequence: eventNumber, storedEvents: [] };
          }),
      },
      projections,
      settings.getSettings,
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("5 seconds");
    assert.isEmpty(sent);

    if (scenario === "long first delay") {
      yield* TestClock.adjust("594 seconds");
      assert.isEmpty(sent);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(sent, 1);
      const next = yield* DateTime.now;
      yield* publish({
        ...base(next),
        type: "run.created",
        payload: {
          ...firstRun,
          id: RunId.make("long-delay-repeat-run"),
          ordinal: 2,
          userMessageId: sent[0]!.messageId,
          requestedAt: next,
          startedAt: next,
          completedAt: next,
        },
      });
      yield* TestClock.adjust("599 seconds");
      assert.lengthOf(sent, 1);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(sent, 2);
      return;
    }

    if (scenario === "live policy") {
      yield* settings.updateSettings({
        delegation: {
          ...delegation,
          idleCheck: {
            firstDelaySeconds: 6,
            maxGapSeconds: 7,
            instructionText: "Check the build.",
          },
        },
      });
      yield* TestClock.adjust("1 second");
      assert.deepEqual(
        sent.map(({ text }) => text),
        ["Idle 6s, running: 1 task. Check the build."],
      );
      assert.equal(sent[0]?.notification?.detail, sent[0]?.text);
      const next = yield* DateTime.now;
      yield* publish({
        ...base(next),
        type: "run.created",
        payload: {
          ...firstRun,
          id: RunId.make("prompt-run"),
          ordinal: 2,
          userMessageId: sent[0]!.messageId,
          requestedAt: next,
          startedAt: next,
          completedAt: next,
        },
      });
      yield* TestClock.adjust("6 seconds");
      assert.lengthOf(sent, 1);
      yield* TestClock.adjust("1 second");
      assert.equal(sent[1]?.text, "Idle 7s, running: 1 task. Check the build.");
      yield* settings.updateSettings({
        delegation: { ...delegation, idleCheck: { firstDelaySeconds: 8 } },
      });
      const reset = yield* DateTime.now;
      yield* publish({
        ...base(reset),
        type: "run.created",
        payload: {
          ...firstRun,
          id: RunId.make("reset-run"),
          ordinal: 3,
          requestedAt: reset,
          startedAt: reset,
          completedAt: reset,
        },
      });
      yield* TestClock.adjust("7 seconds");
      assert.lengthOf(sent, 2);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(sent, 3);
      assert.equal(
        sent[2]?.text,
        "Idle 8s, running: 1 task. Treat this check as a message from the user. Answer any user message you have not answered yet. Then do any work that doesn't wait on a running task. While a child runs, work with it: read what it changed since you last looked, check that against the user's words, and send it what you find, or tell it which part of its work you take and do that part. Ask the user anything you need. Reply only \"…\" when no child changed anything since you last looked and you have no other work.",
      );
      return;
    }

    const now = yield* DateTime.now;
    switch (scenario) {
      case "user message":
        yield* publish({
          ...base(now),
          type: "message.updated",
          payload: {
            id: MessageId.make("user-message"),
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Keep working",
            createdBy: "user",
            creationSource: "web",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        break;
      case "new run":
        yield* publish({
          ...base(now),
          type: "run.created",
          payload: {
            ...firstRun,
            id: RunId.make("user-run"),
            ordinal: 2,
            userMessageId: MessageId.make("user-message"),
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
          },
        });
        break;
      case "stop requested":
        yield* publish({
          ...base(now),
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make("stop"),
            threadId,
            runId: firstRun.id,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            type: "run_interrupt_request",
            message: "Stopping",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        break;
      case "archive":
        yield* publish({
          ...base(now),
          type: "thread.archived",
          payload: { ...thread, archivedAt: now },
        });
        break;
      case "work ends":
      case "work resumes":
        yield* publish({
          ...base(now),
          type: "provider-thread.updated",
          payload: { ...providerThread, pendingBackgroundTasks: [] },
        });
        break;
      case "user_input":
      case "approval":
        yield* publish({
          ...base(now),
          type: "runtime-request.updated",
          payload: {
            id: RuntimeRequestId.make("pending"),
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: scenario === "approval" ? "permission" : scenario,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId,
            },
            createdAt: now,
            resolvedAt: null,
          },
        });
        break;
    }

    if (scenario === "pinned") {
      const { snoozedUntil: _, ...unsnoozed } = thread;
      yield* publish({
        ...base(now),
        type: "thread.pinned",
        payload: { ...unsnoozed, pinnedAt: now },
      });
      yield* TestClock.adjust("9 seconds");
      assert.isEmpty(sent);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(sent, 1);
      return;
    }

    if (scenario === "work resumes") {
      yield* TestClock.adjust("5 seconds");
      const resumedAt = yield* DateTime.now;
      yield* publish({
        ...base(resumedAt),
        type: "provider-thread.updated",
        payload: { ...providerThread, updatedAt: resumedAt },
      });
      yield* TestClock.adjust("9 seconds");
      assert.isEmpty(sent);
      yield* TestClock.adjust("1 second");
      assert.lengthOf(sent, 1);
      return;
    }

    yield* TestClock.adjust("4 seconds");
    assert.isEmpty(sent);
    yield* TestClock.adjust("1 second");
    if (
      scenario !== "background_task" &&
      scenario !== "detached" &&
      scenario !== "subagent" &&
      scenario !== "own run" &&
      scenario !== "snooze ended" &&
      !codemode
    ) {
      yield* TestClock.adjust("2 minutes");
      assert.isEmpty(sent);
      return;
    }
    assert.lengthOf(sent, 1);
    const prompt = sent[0]!;
    assert.equal(prompt.creationSource, "server");
    assert.equal(prompt.dispatchMode.type, "queue_after_active");
    assert.equal(
      prompt.text,
      `Idle 10s, running: ${codemode ? `3 tasks, subagent (${"R".repeat(49)}…), Watching pull request #42` : scenario === "subagent" ? "subagent (Build project)" : "1 task"}.${scenario === "slow command" ? " Past runs: `/r make` 65s-3m, `/r test` 90s." : ""} Treat this check as a message from the user. Answer any user message you have not answered yet. Then do any work that doesn't wait on a running task. While a child runs, work with it: read what it changed since you last looked, check that against the user's words, and send it what you find, or tell it which part of its work you take and do that part. Ask the user anything you need. Reply only "…" when no child changed anything since you last looked and you have no other work.`,
    );
    if (scenario !== "own run") {
      yield* TestClock.adjust("2 minutes");
      assert.lengthOf(sent, 1);
      return;
    }
    const promptAt = yield* DateTime.now;
    yield* publish({
      ...base(promptAt),
      type: "run.created",
      payload: {
        ...firstRun,
        id: RunId.make("prompt-run"),
        ordinal: 2,
        userMessageId: prompt.messageId,
        requestedAt: promptAt,
        startedAt: promptAt,
        completedAt: promptAt,
      },
    });
    yield* TestClock.adjust("19 seconds");
    assert.lengthOf(sent, 1);
    yield* TestClock.adjust("1 second");
    assert.lengthOf(sent, 2);
    assert.match(sent[1]!.text, /^Idle 20s, running: /);
    const repeatAt = yield* DateTime.now;
    yield* publish({
      ...base(repeatAt),
      type: "run.created",
      payload: {
        ...firstRun,
        id: RunId.make("repeat-run"),
        ordinal: 3,
        userMessageId: sent[1]!.messageId,
        requestedAt: repeatAt,
        startedAt: repeatAt,
        completedAt: repeatAt,
      },
    });
    yield* TestClock.adjust("39 seconds");
    assert.lengthOf(sent, 2);
    yield* TestClock.adjust("1 second");
    assert.lengthOf(sent, 3);
    assert.match(sent[2]!.text, /^Idle 40s, /);
    const wakeAt = yield* DateTime.now;
    yield* publish({
      ...base(wakeAt),
      type: "run.created",
      payload: {
        ...firstRun,
        id: RunId.make("wake-run"),
        ordinal: 4,
        userMessageId: MessageId.make("wake-message"),
        requestedAt: wakeAt,
        startedAt: wakeAt,
        completedAt: wakeAt,
      },
    });
    yield* TestClock.adjust("9 seconds");
    assert.lengthOf(sent, 3);
    yield* TestClock.adjust("1 second");
    assert.lengthOf(sent, 4);
    assert.match(sent[3]!.text, /^Idle 10s, /);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(Sqlite.layerMemory),
        ),
        ServerSettingsService.layerTest(),
        Layer.succeed(HostProcess.Environment, { XDG_STATE_HOME: "/state" }),
        FileSystem.layerNoop({
          readFileString: (path) => {
            const text = files.get(path);
            return text === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFileString",
                    pathOrDescriptor: path,
                  }),
                )
              : Effect.succeed(text);
          },
        }),
        Path.layer,
      ),
    ),
  );
});
