import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as TestClock from "effect/testing/TestClock";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  TEST_PROVIDER_DRIVER,
  TEST_PROVIDER_INSTANCE_ID,
} from "../../testkit/PersistenceFixtures.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import {
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { PeerForwarding } from "../peer/PeerForwarding.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import { runForkMigrations } from "../persistence/runForkMigrations.ts";
import { ServerActivation } from "../serverActivation.ts";
import { CompletionWatch, CompletionWatchTiming, layer, noop } from "./CompletionWatch.ts";

const local = descriptorOf("local", "Local");
const remote = EnvironmentId.make("remote");
const callerId = ThreadId.make("caller");
const threadId = ThreadId.make("target");
const runId = RunId.make("run");
const projectId = ProjectId.make("project");
const taskId = NodeId.make("task");
const epoch = DateTime.makeUnsafe(0);
const run = makeRun(threadId, runId, epoch);
const launch = { callerId, threadId, projectId, runId, link: "[Target](t3-thread://target)" };
const scope: McpInvocationScope = {
  environmentId: local.environmentId,
  issuedAt: 0,
  client: undefined,
  requestNamespace: "sender",
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: callerId,
    providerSessionId: "sender",
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
  },
};
const sent: OrchestratorMcpThreadSendResult = {
  threadId,
  runId,
  delivery: "started",
  messageId: MessageId.make("started"),
  status: "running",
};
const send = { scope, sent, request: { notifyOnCompletion: true } };
const day = 86_400_000;
const success = { sequence: 1, storedEvents: [] };

type Threads = ThreadManagement.ThreadManagementService["Service"];
type Forward = PeerForwarding["Service"]["waitForThread"];
const scenario = Effect.fn("CompletionWatchTest.scenario")(function* (
  options: {
    readonly wait?: Threads["waitForThread"];
    readonly remoteWait?: Forward | null;
    readonly dispatch?: Threads["dispatch"];
    readonly shell?: Threads["getThreadShell"];
    readonly records?: Threads["getThreadRecords"];
  } = {},
) {
  const db = yield* Layer.build(NodeSqliteClient.layer({ filename: ":memory:" }));
  const sql = Context.get(db, SqlClient.SqlClient);
  yield* runForkMigrations().pipe(Effect.provide(db));
  const commands: OrchestrationV2ServerCommand[] = [];
  const waits: ThreadManagement.ThreadManagementWaitInput[] = [];
  const forwarded: Parameters<Forward>[] = [];
  const threads = yield* ThreadManagement.ThreadManagementService;
  const peers = yield* PeerForwarding;
  const build = Layer.build(layer).pipe(
    Effect.provide(db),
    Effect.provideService(ThreadManagement.ThreadManagementService, {
      ...threads,
      getThreadShell: options.shell ?? ((id) => Effect.succeed(liveThreadShell(id))),
      getThreadRecords:
        options.records ?? ((id) => Effect.succeed(idleThreadProjection(liveThreadShell(id)))),
      waitForThread: (input) => {
        waits.push(input);
        return options.wait?.(input) ?? Effect.succeed({ threadId, run, timedOut: false });
      },
      dispatch: (command) => {
        commands.push(command);
        return options.dispatch?.(command) ?? Effect.succeed(success);
      },
    }),
    Effect.provideService(CompletionWatchTiming, {
      sweepMs: 30_000,
      localSliceMs: 30_000,
      remoteSliceMs: 45_000,
      retryMs: (failures) => Effect.succeed(1000 * 2 ** failures),
    }),
    Effect.updateContext((context: Context.Context<ServerEnvironment | Scope.Scope>) =>
      options.remoteWait === null
        ? Context.omit(PeerForwarding)(context)
        : Context.add(context, PeerForwarding, {
            ...peers,
            waitForThread: (...args) => {
              forwarded.push(args);
              return (
                options.remoteWait?.(...args) ??
                Effect.succeed({ threadId, runId, status: "completed", timedOut: false })
              );
            },
          }),
    ),
    Effect.map((services) => Context.get(services, CompletionWatch)),
  );
  const rows = sql<{
    state: string;
    reason: string | null;
    failures: number;
    run_id: string;
    operation_id: string;
    target_project_id: string | null;
    target_environment_id: string;
    caller_id: string;
    created_at: number;
    next_attempt_at: number;
    expires_at: number;
    finished_at: number | null;
  }>`SELECT * FROM fork_completion_watches ORDER BY operation_id, target_environment_id`;
  return { build, sql, commands, waits, forwarded, rows };
});

it.effect("keeps both registration paths inert without a database or thread services", () =>
  Effect.gen(function* () {
    const watches = yield* CompletionWatch;
    yield* watches.start();
    yield* watches.registerLaunch(launch);
    yield* watches.registerSend(send);
  }).pipe(Effect.provide(noop)),
);

it.layer(makeMcpTestBaseLayer({ environmentDescriptor: local }))("CompletionWatch", (it) => {
  it.effect.each([undefined, remote])(
    "preserves the launch notice and follows the final answer: %s",
    (environmentId) =>
      Effect.gen(function* () {
        const answerId = RunId.make("answer");
        const { build, commands, waits, forwarded, rows } = yield* scenario({
          wait: () =>
            Effect.succeed({
              threadId,
              run,
              timedOut: false,
              resultRun: makeRun(threadId, answerId, epoch, { status: "interrupted" }),
            }),
          remoteWait: () =>
            Effect.succeed({
              threadId,
              runId,
              timedOut: false,
              status: "completed",
              resultRun: { runId: answerId, status: "interrupted" },
            }),
        });
        const watches = yield* build;
        const activated = yield* Deferred.make<void>();
        yield* watches
          .start()
          .pipe(Effect.provideService(ServerActivation, Deferred.await(activated)));
        yield* watches.registerLaunch({ ...launch, environmentId });
        yield* TestClock.adjust(1);
        assert.isEmpty(commands);
        yield* Deferred.succeed(activated, undefined);
        yield* TestClock.adjust(1);
        const id = `launch-notice:${environmentId ?? "here"}:target:run`;
        assert.deepEqual(commands, [
          {
            type: "message.dispatch",
            commandId: CommandId.make(`server:${id}`),
            messageId: MessageId.make(`message:${id}`),
            threadId: callerId,
            text: `The thread you launched, [Target](t3-thread://target), ended: interrupted. Read it with t3_thread_read threadId target${environmentId ? " environmentId remote" : ""}.`,
            notification: {
              source: { kind: "system", launchedThreadId: threadId },
              threads: [environmentId ? { threadId, environmentId } : { threadId }],
              outcome: "cancelled",
              summary: "Launched thread interrupted",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          },
        ]);
        const input = { threadId, runId, untilDelegatedWorkSettled: true };
        if (environmentId === undefined) {
          assert.deepEqual(waits, [{ ...input, projectId, timeoutMs: 30_000 }]);
          assert.isEmpty(forwarded);
        } else {
          assert.isEmpty(waits);
          assert.deepEqual(forwarded, [
            [
              {
                ...scope,
                requestNamespace: "completion-watch:caller",
                thread: {
                  threadId: callerId,
                  providerSessionId: "completion-watch:target",
                  providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
                },
              },
              remote,
              { ...input, timeoutMs: 45_000 },
            ],
          ]);
        }
        const [row] = yield* rows;
        assert.equal(row?.state, "delivered");
        assert.equal(row?.target_project_id, environmentId ? null : projectId);
        assert.equal(row?.operation_id, runId);
      }),
  );

  it.effect.each([
    ["started", "0d8c76b184c47dfd6d2714b52db89de2"],
    ["queued", "028ad1cc0f58ee4c1969906c79157b75"],
    ["steered", "c50e051618a2e79d8469297ec0b3f16a"],
    ["restarted", "8b5b43333fed88a67b51b0322de54be2"],
  ] as const)("wakes send with the harness-aware system source: %s", ([delivery, digest]) =>
    Effect.gen(function* () {
      const { build, commands, rows } = yield* scenario();
      const watches = yield* build;
      yield* watches.start();
      yield* TestClock.adjust(1);
      const environmentId = delivery === "restarted" ? remote : undefined;
      const input = {
        ...send,
        environmentId,
        sent: { ...sent, delivery, messageId: MessageId.make(delivery) },
      };
      yield* watches.registerSend(input);
      yield* TestClock.adjust(1);
      assert.deepEqual(commands, [
        {
          type: "message.dispatch",
          commandId: CommandId.make(`server:send-notice:${digest}`),
          messageId: MessageId.make(`message:send-notice:${digest}`),
          threadId: callerId,
          text: `The thread you messaged, target, ended: completed. Read it with t3_thread_read threadId target${environmentId ? " environmentId remote" : ""}.`,
          notification: {
            source: { kind: "system", launchedThreadId: threadId },
            threads: [environmentId ? { threadId, environmentId } : { threadId }],
            outcome: "completed",
            summary: "Messaged thread completed",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        },
      ]);
      const before = yield* rows;
      assert.equal(before[0]?.state, "delivered");
      assert.equal(
        before[0]?.target_project_id,
        environmentId ? null : liveThreadShell(threadId).projectId,
      );
      yield* watches.registerSend(input);
      yield* TestClock.adjust(1);
      assert.deepEqual(yield* rows, before);
      assert.lengthOf(commands, 1);
    }),
  );

  it.effect(
    "recovers a pending watch after scope closure, preserving its original run and deadline",
    () =>
      Effect.gen(function* () {
        const settled = yield* Deferred.make<void>();
        const { build, commands, waits, rows } = yield* scenario({
          wait: () => Deferred.await(settled).pipe(Effect.as({ threadId, run, timedOut: false })),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* build;
            yield* first.registerSend(send);
            const initial = yield* rows;
            yield* first.start();
            yield* TestClock.adjust(1);
            yield* first.registerSend({
              ...send,
              sent: { ...sent, runId: RunId.make("different") },
            });
            yield* TestClock.adjust(30_001);
            assert.deepEqual(yield* rows, initial);
            assert.lengthOf(waits, 1);
          }),
        );
        assert.isEmpty(commands);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const second = yield* build;
            yield* second.start();
            yield* TestClock.adjust(1);
            yield* Deferred.succeed(settled, undefined);
            yield* TestClock.adjust(1);
            assert.equal((yield* rows)[0]?.state, "delivered");
            assert.lengthOf(commands, 1);
          }),
        );
        const third = yield* build;
        yield* third.start();
        yield* TestClock.adjust(30_001);
        assert.lengthOf(waits, 2);
        assert.lengthOf(commands, 1);
      }),
  );

  it.effect(
    "replays identical IDs after a successful dispatch with a failed SQLite acknowledgement",
    () =>
      Effect.gen(function* () {
        let accepted = false;
        const { build, commands, rows, sql } = yield* scenario({
          dispatch: () => {
            if (accepted) return Effect.succeed({ ...success, replayed: true as const });
            accepted = true;
            return Effect.succeed(success);
          },
        });
        yield* sql`CREATE TRIGGER fail_delivery BEFORE UPDATE OF state ON fork_completion_watches
      WHEN NEW.state = 'delivered' BEGIN SELECT RAISE(ABORT, 'crash'); END`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* build;
            yield* first.registerSend(send);
            yield* first.start();
            yield* TestClock.adjust(1);
            assert.lengthOf(commands, 1);
            assert.equal((yield* rows)[0]?.state, "pending");
          }),
        );
        yield* sql`DROP TRIGGER fail_delivery`;
        const second = yield* build;
        yield* second.start();
        yield* TestClock.adjust(1001);
        assert.lengthOf(commands, 2);
        assert.deepEqual(commands[0], commands[1]);
        assert.equal((yield* rows)[0]?.state, "delivered");
      }),
  );
  it.effect("ignores self notices, opt-outs, and non-thread callers", () =>
    Effect.gen(function* () {
      const { build, rows } = yield* scenario();
      const watches = yield* build;
      yield* watches.registerLaunch({ ...launch, threadId: callerId });
      yield* watches.registerSend({ ...send, sent: { ...sent, threadId: callerId } });
      yield* watches.registerSend({ ...send, scope: { ...scope, thread: undefined } });
      yield* watches.registerSend({ ...send, request: {} });
      yield* watches.registerSend({ ...send, request: { notifyOnCompletion: false } });
      assert.isEmpty(yield* rows);
      yield* watches.registerSend({
        ...send,
        environmentId: remote,
        sent: { ...sent, threadId: callerId },
      });
      assert.lengthOf(yield* rows, 1);
    }),
  );

  it.effect("suppresses only completions already owned by the calling parent", () =>
    Effect.gen(function* () {
      const followUp = NodeId.make("follow-up");
      const initialRun = RunId.make("initial");
      const other = ThreadId.make("other");
      const task: OrchestrationV2Subagent = {
        id: taskId,
        threadId: callerId,
        runId: null,
        parentNodeId: NodeId.make("root"),
        childThreadId: threadId,
        origin: "app_owned",
        createdBy: "agent",
        driver: TEST_PROVIDER_DRIVER,
        providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        providerThreadId: null,
        nativeTaskRef: null,
        prompt: "Work",
        title: null,
        model: null,
        status: "running",
        result: null,
        startedAt: epoch,
        completedAt: null,
        updatedAt: epoch,
      };
      const parent = idleThreadProjection(liveThreadShell(callerId));
      const child = idleThreadProjection(liveThreadShell(threadId));
      const { build, rows } = yield* scenario({
        records: (id, _fields, filter) => {
          if (id === threadId)
            return Effect.succeed({
              ...child,
              thread: {
                ...child.thread,
                lineage: {
                  parentThreadId: callerId,
                  rootThreadId: callerId,
                  relationshipToParent: "subagent" as const,
                },
                forkedFrom: { type: "node" as const, nodeId: taskId },
              },
              runs: [makeRun(threadId, initialRun, epoch), { ...run, delegatedTaskId: followUp }],
            });
          const tasks = [
            { ...task, childThreadId: other },
            { ...task, id: followUp },
            {
              ...task,
              id: NodeId.make("remote"),
              childThreadId: null,
              remoteChild: { environmentId: remote, threadId, runId, label: "Peer" },
            },
          ];
          if (filter?.subagentIds?.[0] === taskId && initial) tasks[0] = task;
          return Effect.succeed({
            ...parent,
            subagents: tasks.filter((item) => filter?.subagentIds?.includes(item.id) ?? true),
          });
        },
      });
      let initial = true;
      const watches = yield* build;
      yield* watches.registerSend({ ...send, sent: { ...sent, runId: initialRun } });
      initial = false;
      yield* watches.registerSend(send);
      const peerSend = { ...send, environmentId: remote };
      yield* watches.registerSend(peerSend);
      yield* watches.registerSend({ ...peerSend, sent: { ...sent, runId: initialRun, taskId } });
      for (const delivery of ["steered", "restarted"] as const) {
        yield* watches.registerSend({
          ...peerSend,
          sent: { ...sent, delivery, runId: initialRun },
        });
      }
      assert.isEmpty(yield* rows);
      yield* watches.registerSend({
        ...send,
        scope: {
          ...scope,
          thread: {
            threadId: other,
            providerSessionId: "other",
            providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
          },
        },
      });
      yield* watches.registerSend({ ...send, sent: { ...sent, runId: initialRun } });
      yield* watches.registerSend({
        ...peerSend,
        sent: { ...sent, runId: initialRun, delivery: "queued" },
      });
      assert.deepEqual(
        (yield* rows).map((row) => `${row.caller_id}:${row.target_environment_id}`).toSorted(),
        ["caller:local", "caller:remote", "other:local"],
      );
    }),
  );

  it.effect("retries transient wait and dispatch failures only when due", () =>
    Effect.gen(function* () {
      let firstWait = true;
      let firstDispatch = true;
      const { build, rows, commands, waits } = yield* scenario({
        wait: () => {
          if (!firstWait) return Effect.succeed({ threadId, run, timedOut: false });
          firstWait = false;
          return Effect.fail(
            new ThreadManagement.ThreadManagementProjectionLoadError({
              projectId,
              threadId,
              cause: "busy",
            }),
          );
        },
        dispatch: (command) => {
          if (!firstDispatch) return Effect.succeed(success);
          firstDispatch = false;
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "busy",
            }),
          );
        },
      });
      const watches = yield* build;
      yield* watches.registerLaunch(launch);
      const now = yield* Clock.currentTimeMillis;
      yield* watches.start();
      yield* TestClock.adjust(999);
      assert.lengthOf(waits, 1);
      assert.equal((yield* rows)[0]?.next_attempt_at, now + 1000);
      yield* TestClock.adjust(2000);
      assert.lengthOf(commands, 1);
      assert.equal((yield* rows)[0]?.failures, 2);
      assert.equal((yield* rows)[0]?.next_attempt_at, now + 3000);
      yield* TestClock.adjust(2);
      assert.lengthOf(commands, 2);
      assert.equal((yield* rows)[0]?.state, "delivered");
    }),
  );

  it.effect("keeps remote work pending while forwarding is unavailable", () =>
    Effect.gen(function* () {
      const { build, rows, commands } = yield* scenario({ remoteWait: null });
      const watches = yield* build;
      yield* watches.registerLaunch({ ...launch, environmentId: remote });
      yield* watches.start();
      yield* TestClock.adjust(1);
      const [row] = yield* rows;
      assert.equal(row?.state, "pending");
      assert.equal(row?.failures, 1);
      assert.isEmpty(commands);
    }),
  );

  it.effect.each(["thread_not_found", "run_not_found", "capability_denied"] as const)(
    "drops confirmed peer refusal: %s",
    (code) =>
      Effect.gen(function* () {
        const { build, rows, commands } = yield* scenario({
          remoteWait: () => Effect.fail(new OrchestratorMcpFailure({ code, message: "Gone" })),
        });
        const watches = yield* build;
        yield* watches.registerLaunch({ ...launch, environmentId: remote });
        yield* watches.start();
        yield* TestClock.adjust(1);
        const [row] = yield* rows;
        assert.equal(row?.state, "dropped");
        assert.equal(row?.reason, code);
        assert.isEmpty(commands);
      }),
  );

  it.effect.each(["thread", "run", "projection"])(
    "drops a missing local %s and retains the tombstone",
    (missing) =>
      Effect.gen(function* () {
        const { build, rows, commands, waits } = yield* scenario({
          wait: () =>
            Effect.fail(
              missing === "run"
                ? new ThreadManagement.ThreadManagementRunNotFoundError({ threadId, runId })
                : missing === "thread"
                  ? new ThreadManagement.ThreadManagementThreadNotFoundError({
                      threadId,
                      projectId,
                    })
                  : new ThreadManagement.ThreadManagementProjectionLoadError({
                      projectId,
                      threadId,
                      cause: new OrchestratorProjectionError({
                        threadId,
                        cause: new ProjectionStoreThreadNotFoundError({ threadId }),
                      }),
                    }),
            ),
        });
        const watches = yield* build;
        yield* watches.registerLaunch(launch);
        yield* watches.start();
        yield* TestClock.adjust(1);
        const before = yield* rows;
        assert.equal(before[0]?.state, "dropped");
        assert.equal(before[0]?.reason, missing === "run" ? "run_not_found" : "thread_not_found");
        yield* watches.registerLaunch(launch);
        yield* TestClock.adjust(1);
        assert.deepEqual(yield* rows, before);
        assert.lengthOf(waits, 1);
        assert.isEmpty(commands);
      }),
  );

  it.effect.each(["missing", "archived", "deleted", "archive race", "delete race"])(
    "does not wake a lost caller: %s",
    (state) =>
      Effect.gen(function* () {
        const { build, rows, commands } = yield* scenario({
          shell: (id) =>
            Effect.succeed(
              state === "missing"
                ? null
                : {
                    ...liveThreadShell(id),
                    archivedAt: state === "archived" ? epoch : null,
                    deletedAt: state === "deleted" ? epoch : null,
                  },
            ),
          dispatch: (command) =>
            Effect.fail(
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause:
                  state === "archive race"
                    ? `Thread ${callerId} is archived.`
                    : new ProjectionStoreThreadNotFoundError({ threadId: callerId }),
              }),
            ),
        });
        const watches = yield* build;
        yield* watches.registerLaunch(launch);
        yield* watches.start();
        yield* TestClock.adjust(1);
        const [row] = yield* rows;
        assert.equal(row?.state, "dropped");
        assert.equal(
          row?.reason,
          state.startsWith("archive") ? "caller_archived" : "caller_deleted",
        );
        assert.lengthOf(commands, state.endsWith("race") ? 1 : 0);
      }),
  );

  it.effect.each(["previously rejected", "id conflict"] as const)(
    "drops immediately when the deterministic command is permanently rejected: %s",
    (kind) =>
      Effect.gen(function* () {
        const { build, rows, commands } = yield* scenario({
          dispatch: (command) =>
            Effect.fail(
              kind === "previously rejected"
                ? new OrchestratorCommandPreviouslyRejectedError({
                    commandId: command.commandId,
                    commandType: command.type,
                    detail: "Rejected",
                  })
                : new OrchestratorCommandIdConflictError({
                    commandId: command.commandId,
                    commandType: command.type,
                    receiptThreadId: threadId,
                    commandThreadId: callerId,
                  }),
            ),
        });
        const watches = yield* build;
        yield* watches.registerLaunch(launch);
        yield* watches.start();
        yield* TestClock.adjust(1);
        const [row] = yield* rows;
        assert.equal(row?.state, "dropped");
        assert.equal(
          row?.reason,
          kind === "previously rejected" ? "command_previously_rejected" : "command_id_conflict",
        );
        assert.lengthOf(commands, 1);
      }),
  );

  it.effect("expires after seven days and sweeps only old terminal rows", () =>
    Effect.gen(function* () {
      const { build, rows, commands, waits, sql } = yield* scenario();
      const watches = yield* build;
      yield* watches.registerLaunch(launch);
      const now = yield* Clock.currentTimeMillis;
      assert.equal((yield* rows)[0]?.expires_at, now + 7 * day);
      yield* sql`UPDATE fork_completion_watches SET expires_at = ${now}`;
      yield* watches.start();
      yield* TestClock.adjust(1);
      assert.isEmpty(waits);
      assert.isEmpty(commands);
      assert.equal((yield* rows)[0]?.reason, "expired");
      yield* sql`UPDATE fork_completion_watches SET finished_at = ${now - 30 * day + 45_000}`;
      yield* TestClock.adjust(30_000);
      assert.lengthOf(yield* rows, 1);
      yield* TestClock.adjust(30_000);
      assert.isEmpty(yield* rows);
    }),
  );

  it.effect("reports successful launch and send with safe recovery advice on a failed insert", () =>
    Effect.gen(function* () {
      const { build, sql } = yield* scenario();
      const watches = yield* build;
      yield* sql`CREATE TRIGGER reject_insert BEFORE INSERT ON fork_completion_watches BEGIN SELECT RAISE(ABORT, 'full'); END`;
      const failedLaunch = yield* Effect.flip(
        watches.registerLaunch({ ...launch, clientRequestId: "id" }),
      );
      const failedSend = yield* Effect.flip(watches.registerSend(send));
      assert.equal(failedLaunch.code, "orchestration_error");
      assert.match(
        failedLaunch.message,
        /launch already succeeded.*Retry with the same clientRequestId/,
      );
      assert.equal(failedSend.code, "orchestration_error");
      assert.match(failedSend.message, /send already succeeded.*t3_thread_read/);
    }),
  );
  it.effect(
    "bounds each lane, rotates timed out waits, and never starts a second slice for an active key",
    () =>
      Effect.gen(function* () {
        const { build, waits, forwarded, commands, rows } = yield* scenario({
          wait: () => Effect.sleep(100).pipe(Effect.as({ threadId, run, timedOut: true })),
          remoteWait: () =>
            Effect.sleep(100).pipe(
              Effect.as({ threadId, runId, status: "running" as const, timedOut: true }),
            ),
        });
        const watches = yield* build;
        for (let i = 0; i < 17; i++) {
          const target = { ...launch, threadId: ThreadId.make(`target:${i}`) };
          yield* watches.registerLaunch(target);
          if (i < 9) yield* watches.registerLaunch({ ...target, environmentId: remote });
        }
        yield* watches.start();
        yield* watches.start();
        yield* TestClock.adjust(50);
        assert.lengthOf(waits, 16);
        assert.lengthOf(forwarded, 8);
        yield* TestClock.adjust(60);
        assert.equal(new Set(waits.map((input) => input.threadId)).size, 17);
        assert.equal(new Set(forwarded.map(([, , input]) => input.threadId)).size, 9);
        assert.isTrue((yield* rows).every((row) => row.state === "pending" && row.failures === 0));
        assert.isEmpty(commands);
      }),
  );

  it.effect(
    "repairs a missed signal on the next sweep and resolves a missing project from the target",
    () =>
      Effect.gen(function* () {
        const { build, waits, rows, sql } = yield* scenario();
        const watches = yield* build;
        yield* watches.registerLaunch(launch);
        const now = yield* Clock.currentTimeMillis;
        yield* sql`UPDATE fork_completion_watches SET next_attempt_at = ${now + day}, target_project_id = NULL`;
        yield* watches.start();
        yield* TestClock.adjust(1);
        yield* sql`UPDATE fork_completion_watches SET next_attempt_at = ${now}`;
        yield* TestClock.adjust(29_990);
        assert.isEmpty(waits);
        yield* TestClock.adjust(20);
        assert.equal(waits[0]?.projectId, liveThreadShell(threadId).projectId);
        assert.equal((yield* rows)[0]?.state, "delivered");
      }),
  );

  it.effect(
    "passes messageId for local and remote send waits and persists a moved follow-up run on timeout",
    () =>
      Effect.gen(function* () {
        const followUpRunId = RunId.make("follow-up-run");
        const localMessageId = MessageId.make("local-steered-msg");
        const remoteMessageId = MessageId.make("remote-steered-msg");
        let localCalls = 0;
        let remoteCalls = 0;
        const { build, waits, forwarded, commands, rows } = yield* scenario({
          wait: () => {
            localCalls += 1;
            if (localCalls === 1) {
              return Effect.sleep(50).pipe(
                Effect.as({
                  threadId,
                  run: makeRun(threadId, followUpRunId, epoch),
                  timedOut: true,
                }),
              );
            }
            return Effect.sleep(50).pipe(
              Effect.as({
                threadId,
                run: makeRun(threadId, followUpRunId, epoch),
                timedOut: false,
              }),
            );
          },
          remoteWait: (_scope, _env, input) => {
            remoteCalls += 1;
            if (remoteCalls === 1) {
              return Effect.sleep(50).pipe(
                Effect.as({
                  threadId: input.threadId,
                  runId: followUpRunId,
                  status: "running" as const,
                  timedOut: true,
                }),
              );
            }
            return Effect.sleep(50).pipe(
              Effect.as({
                threadId: input.threadId,
                runId: followUpRunId,
                status: "completed" as const,
                timedOut: false,
              }),
            );
          },
        });
        const watches = yield* build;
        yield* watches.registerSend({
          ...send,
          sent: { ...sent, delivery: "steered", messageId: localMessageId, runId },
        });
        yield* watches.registerSend({
          ...send,
          environmentId: remote,
          sent: { ...sent, delivery: "steered", messageId: remoteMessageId, runId },
        });
        yield* watches.start();
        yield* TestClock.adjust(55);
        assert.isEmpty(commands);
        assert.deepEqual(
          (yield* rows).map((row) => ({
            op: row.operation_id,
            runId: row.run_id,
            failures: row.failures,
          })),
          [
            { op: localMessageId, runId: followUpRunId, failures: 0 },
            { op: remoteMessageId, runId: followUpRunId, failures: 0 },
          ],
        );
        yield* TestClock.adjust(55);
        assert.deepEqual(
          waits.map((input) => ({ runId: input.runId, messageId: input.messageId })),
          [
            { runId, messageId: localMessageId },
            { runId: followUpRunId, messageId: localMessageId },
          ],
        );
        assert.deepEqual(
          forwarded.map(([, , input]) => ({ runId: input.runId, messageId: input.messageId })),
          [
            { runId, messageId: remoteMessageId },
            { runId: followUpRunId, messageId: remoteMessageId },
          ],
        );
        assert.deepEqual(
          (yield* rows).map((row) => row.state),
          ["delivered", "delivered"],
        );
        assert.lengthOf(commands, 2);
      }),
  );

  it.effect("resets retry backoff after a healthy timed-out slice", () =>
    Effect.gen(function* () {
      let attemptCount = 0;
      const { build, rows } = yield* scenario({
        wait: (input) => {
          attemptCount += 1;
          if (attemptCount === 1 || attemptCount === 3) {
            return Effect.fail(
              new ThreadManagement.ThreadManagementProjectionLoadError({
                projectId: input.projectId,
                threadId: input.threadId,
                cause: "transient wait error",
              }),
            );
          }
          if (attemptCount === 2) {
            return Effect.sleep(50).pipe(Effect.as({ threadId, run, timedOut: true }));
          }
          return Effect.succeed({ threadId, run, timedOut: false });
        },
      });
      const watches = yield* build;
      yield* watches.registerLaunch(launch);
      yield* watches.start();
      yield* TestClock.adjust(1);
      assert.equal((yield* rows)[0]?.failures, 1);
      // After 1000ms retry, attempt #2 times out cleanly (50ms) and resets failures -> 0,
      // then attempt #3 fails and schedules a 1000ms retry (not 2000ms).
      yield* TestClock.adjust(1_055);
      assert.equal(attemptCount, 3);
      assert.equal((yield* rows)[0]?.failures, 1);
      yield* TestClock.adjust(1_005);
      assert.equal((yield* rows)[0]?.state, "delivered");
    }),
  );

  it.effect(
    "does not suppress a send watch when the parent task is disposed or already finished without a run task",
    () =>
      Effect.gen(function* () {
        const initialRun = RunId.make("initial");
        const disposedTask: OrchestrationV2Subagent = {
          id: taskId,
          threadId: callerId,
          runId: null,
          parentNodeId: NodeId.make("root"),
          childThreadId: threadId,
          origin: "app_owned",
          createdBy: "agent",
          driver: TEST_PROVIDER_DRIVER,
          providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
          providerThreadId: null,
          nativeTaskRef: null,
          prompt: "Work",
          title: null,
          model: null,
          status: "completed",
          result: "Done",
          completionDelivery: { state: "disposed", observedByRunId: null },
          startedAt: epoch,
          completedAt: epoch,
          updatedAt: epoch,
        };
        const finishedTask: OrchestrationV2Subagent = {
          ...disposedTask,
          completionDelivery: undefined,
        };
        const remoteDisposedTask: OrchestrationV2Subagent = {
          ...disposedTask,
          id: NodeId.make("remote-disposed"),
          childThreadId: null,
          remoteChild: { environmentId: remote, threadId, runId, label: "Peer" },
        };
        const parent = idleThreadProjection(liveThreadShell(callerId));
        const child = idleThreadProjection(liveThreadShell(threadId));
        let localTask = disposedTask;
        const { build, rows } = yield* scenario({
          records: (id) => {
            if (id === threadId)
              return Effect.succeed({
                ...child,
                thread: {
                  ...child.thread,
                  lineage: {
                    parentThreadId: callerId,
                    rootThreadId: callerId,
                    relationshipToParent: "subagent" as const,
                  },
                  forkedFrom: { type: "node" as const, nodeId: taskId },
                },
                runs: [makeRun(threadId, initialRun, epoch)],
              });
            return Effect.succeed({ ...parent, subagents: [localTask, remoteDisposedTask] });
          },
        });
        const watches = yield* build;
        yield* watches.registerSend({
          ...send,
          sent: { ...sent, messageId: MessageId.make("local-disposed"), runId: initialRun },
        });
        localTask = finishedTask;
        yield* watches.registerSend({
          ...send,
          sent: { ...sent, messageId: MessageId.make("local-finished"), runId: initialRun },
        });
        yield* watches.registerSend({
          ...send,
          environmentId: remote,
          sent: { ...sent, messageId: MessageId.make("remote-disposed"), runId },
        });
        assert.deepEqual(
          (yield* rows).map((row) => row.operation_id),
          ["local-disposed", "local-finished", "remote-disposed"],
        );
      }),
  );

  it.effect(
    "rechecks the caller after a peer wait and checks expiry again after a local wait",
    () =>
      Effect.gen(function* () {
        let archivedAt: DateTime.Utc | null = null;
        const { build, rows, sql, commands, forwarded } = yield* scenario({
          wait: () => Effect.sleep(50).pipe(Effect.as({ threadId, run, timedOut: false })),
          remoteWait: () =>
            Effect.sleep(20).pipe(
              Effect.as({ threadId, runId, status: "completed" as const, timedOut: false }),
            ),
          shell: (id) => Effect.succeed({ ...liveThreadShell(id), archivedAt }),
        });
        const watches = yield* build;
        yield* watches.registerLaunch(launch);
        yield* watches.registerLaunch({ ...launch, environmentId: remote });
        yield* sql`UPDATE fork_completion_watches SET expires_at = created_at + 30`;
        yield* watches.start();
        yield* TestClock.adjust(10);
        assert.lengthOf(forwarded, 1);
        archivedAt = epoch;
        yield* TestClock.adjust(50);
        assert.deepEqual(
          (yield* rows).map((row) => row.reason),
          ["expired", "caller_archived"],
        );
        assert.isEmpty(commands);
      }),
  );
});
