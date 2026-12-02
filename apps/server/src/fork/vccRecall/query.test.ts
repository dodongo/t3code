import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Schema from "effect/Schema";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ThreadLaunchService } from "../../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { RemoteDelegation } from "../../peer/RemoteDelegation.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ScheduledTaskService } from "../../scheduledTasks/ScheduledTaskService.ts";
import { SecretRequests } from "../../secrets/SecretRequests.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import { NodeHttpServer } from "@effect/platform-node";
import {
  EnvironmentId,
  OrchestrationV2TurnItemJson,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import { CurrentTransformer } from "effect/sql/Statement";
import * as Layer from "effect/Layer";
import { runMigrations } from "../../persistence/Migrations.ts";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import {
  idleThreadProjection,
  liveThreadShell,
  liveThreadsLayer,
} from "../../mcp/McpToolAccess.testkit.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { recall } from "./query.ts";
import { handlers, toolkit } from "./toolkit.ts";

const decodeItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItemJson);
const database = NodeSqliteClient.layer({ filename: ":memory:" });
const withReaderPool = <A, E>(effect: Effect.Effect<A, E, SqlClient>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-recall-test-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* setup;
      return yield* effect;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
const caller = ThreadId.make("caller");
const time = "2026-11-01T00:00:00.000Z";

const setup = Effect.gen(function* () {
  yield* runMigrations();
  const sql = yield* SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
    VALUES (${caller}, 'project', 'caller', 'pi', 'full-access', 'default', ${time}, ${time}, '{}')
  `;
});

const addItem = Effect.fnUntraced(function* (
  thread: string,
  id: string,
  type: string,
  body: object,
  provider?: string,
) {
  const sql = yield* SqlClient;
  const fields = { runId: null as string | null, ...body };
  const payload = {
    id,
    threadId: thread,
    nodeId: null,
    providerThreadId: provider ?? null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: time,
    completedAt: time,
    updatedAt: time,
    type,
    ...(type === "dynamic_tool" ? { toolName: null, input: null } : {}),
    ...(type === "compaction" ? { driver: null } : {}),
    ...(type === "user_message" ? { createdBy: "user", creationSource: "web" } : {}),
    ...fields,
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, run_id, provider_thread_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${id}, ${thread}, ${fields.runId}, ${provider ?? null}, 0, ${type}, 'completed', ${time}, ${JSON.stringify(payload)})
  `;
  return payload;
});

it.effect("recall: scopes messages and returns their activity item identifier", () =>
  Effect.gen(function* () {
    yield* setup;
    for (const thread of [caller, "unrelated"]) {
      yield* addItem(thread, `item-${thread}`, "user_message", {
        messageId: `message-${thread}`,
        inputIntent: "turn_start",
        text: "shared needle",
        attachments: [],
      });
    }
    const result = yield* recall(caller, { query: "needle", role: "user" });
    assert.deepEqual(result, {
      hits: [
        {
          threadId: caller,
          itemId: TurnItemId.make("item-caller"),
          kind: "user_message",
          time,
          snippet: "shared needle",
          totalChars: 13,
        },
      ],
      truncated: false,
      scannedAll: true,
    });
  }).pipe(Effect.provide(database)),
);

it.effect("recall: finds its own tool input and ignores an unrelated or deleted thread", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient;
    yield* addItem(caller, "own", "dynamic_tool", { input: { label: "input needle" } });
    yield* addItem("other", "other", "dynamic_tool", { input: { label: "input needle" } });
    yield* addItem(caller, "rolled-back", "dynamic_tool", {
      input: { label: "input needle" },
      runId: "rolled-back-run",
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('rolled-back-run', ${caller}, 1, 'pi', 'rolled_back', ${time}, '{}')
    `;
    assert.deepEqual(
      (yield* recall(caller, { query: "input needle" })).hits.map(({ itemId }) => itemId),
      ["own"],
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${time} WHERE thread_id = ${caller}`;
    assert.isEmpty((yield* recall(caller, { query: "input needle" })).hits);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: finds a proposed plan's text after an embedded NUL", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "plan", "proposed_plan", {
      planId: "plan",
      markdown: `${"x".repeat(350)}\0plan needle`,
      streaming: false,
    });
    const { hits } = yield* recall(caller, { query: "plan needle" });
    assert.equal(hits[0]?.kind, "proposed_plan");
    assert.include(hits[0]?.snippet, "plan needle");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: excludes a queued prompt committed after visibility was read", () =>
  withReaderPool(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const scannedVisibility = yield* Deferred.make<void>();
      const write = yield* Deferred.await(scannedVisibility).pipe(
        Effect.andThen(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('late-run', ${caller}, 1, 'pi', 'queued', '{}', '{}')
        `;
              yield* addItem(caller, "late-prompt", "user_message", {
                runId: "late-run",
                messageId: "late-prompt",
                inputIntent: "queued_turn",
                text: "late needle",
                attachments: [],
              });
              yield* addItem(caller, "late-summary", "compaction", { summary: "late needle" });
            }),
          ),
        ),
        Effect.forkChild,
      );
      const clock = yield* Clock.Clock;
      let ticks = 0;
      const result = yield* recall(caller, { query: "late needle" }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.suspend(() =>
            ++ticks === 2
              ? Deferred.succeed(scannedVisibility, undefined).pipe(
                  Effect.andThen(Fiber.join(write)),
                  Effect.orDie,
                  Effect.as(0),
                )
              : Effect.succeed(0),
          ),
        }),
      );
      assert.isEmpty(result.hits);
      assert.deepEqual(
        (yield* recall(caller, { query: "late needle" })).hits.map(({ itemId }) => itemId),
        ["late-summary"],
      );
    }),
  ),
);

it.effect("recall: keeps match offsets after expanding Unicode case folds", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "unicode", "compaction", { summary: `${"İ".repeat(200)}needle` });
    const { hits } = yield* recall(caller, { query: "NEEDLE" });
    assert.equal(hits[0]?.snippet, `${"İ".repeat(100)}needle`);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: starts snippets after a surrogate pair they would split", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "emoji", "compaction", { summary: `🙂${"x".repeat(99)}needle` });
    const { hits } = yield* recall(caller, { query: "needle" });
    assert.equal(hits[0]?.snippet, `${"x".repeat(99)}needle`);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: returns both hits when the newest has a 4.1 KB tool name", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "older-summary", "compaction", { summary: "shared needle" });
    const toolName = "x".repeat(99) + "🙂";
    yield* addItem(caller, "newer-tool", "dynamic_tool", {
      toolName: toolName + "x".repeat(3997),
      output: "shared needle",
    });
    const sql = yield* SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 1 WHERE turn_item_id = 'newer-tool'`;
    const result = yield* recall(caller, { query: "shared needle" });
    assert.deepEqual(
      result.hits.map(({ itemId }) => itemId),
      ["newer-tool", "older-summary"],
    );
    assert.equal(result.hits[0]?.toolName, toolName);
    assert.isFalse(result.truncated);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: skips a hit whose exact item ID exceeds the response budget", () =>
  Effect.gen(function* () {
    yield* setup;
    for (const id of ["older-1", "older-2", "x".repeat(4178)]) {
      yield* addItem(caller, id, "compaction", { summary: "shared needle" });
    }
    const { hits, truncated, scannedAll } = yield* recall(caller, { query: "shared needle" });
    assert.deepEqual(
      hits.map(({ itemId }) => itemId),
      ["older-2", "older-1"],
    );
    assert.isTrue(truncated);
    assert.isTrue(scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: returns a lone hit whose long item ID would not fit a cursor", () =>
  Effect.gen(function* () {
    yield* setup;
    const id = "x".repeat(2000);
    yield* addItem(caller, id, "compaction", { summary: "shared needle" });
    const result = yield* recall(caller, { query: "shared needle" });
    assert.deepEqual(
      result.hits.map(({ itemId }) => itemId),
      [id],
    );
    assert.isFalse(result.truncated);
    assert.notProperty(result, "next");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: advances at least one row per call when the deadline already passed", () =>
  Effect.gen(function* () {
    yield* setup;
    const expected = ["late-0", "late-1", "late-2"];
    for (const id of expected) yield* addItem(caller, id, "compaction", { summary: "needle" });
    const clock = yield* Clock.Clock;
    const ids = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      let ticks = 0;
      const result = yield* recall(caller, {
        query: "needle",
        order: "asc",
        ...(cursor !== undefined && { cursor }),
      }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.sync(() => (++ticks < 2 ? 0 : 2500)),
        }),
      );
      ids.push(...result.hits.map(({ itemId }) => itemId));
      cursor = "next" in result ? result.next : undefined;
      assert.equal(result.scannedAll, page === 2);
    }
    assert.deepEqual(ids, expected);
    assert.isUndefined(cursor);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: rejects a cursor for a row outside the caller's thread", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem("other", "foreign", "compaction", { summary: "needle" });
    const sql = yield* SqlClient;
    const [row] = yield* sql<{ ordinal: number; rowid: number }>`
      SELECT ordinal, rowid FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'foreign'
    `;
    const cursor = Buffer.from(JSON.stringify([1, row!.ordinal, row!.rowid])).toString("base64url");
    const failure = yield* Effect.flip(recall(caller, { query: "needle", cursor }));
    assert.propertyVal(failure, "code", "invalid_request");
  }).pipe(Effect.provide(database)),
);

it.effect(
  "recall: centers the snippet on the term with the fewest non-overlapping occurrences",
  () =>
    Effect.gen(function* () {
      yield* setup;
      yield* addItem(caller, "overlap", "compaction", {
        summary: `aaaaaaaa${"-".repeat(300)}marker`,
      });
      const { hits } = yield* recall(caller, { query: "aaaa marker" });
      assert.isTrue(hits[0]?.snippet.startsWith("-"));
      assert.include(hits[0]?.snippet, "marker");
    }).pipe(Effect.provide(database)),
);

it.effect("recall: requires every term in any order and keeps quoted phrases together", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "phrase", "compaction", { summary: "Fast build, then DEPLOY" });
    yield* addItem(caller, "separate", "compaction", {
      summary: "Fast and safe build, then deploy",
    });
    yield* addItem(caller, "missing", "compaction", { summary: "Fast build only" });
    const ids = (query: string) =>
      recall(caller, { query }).pipe(Effect.map(({ hits }) => hits.map(({ itemId }) => itemId)));
    assert.deepEqual(yield* ids("deploy build fast"), ["separate", "phrase"]);
    assert.deepEqual(yield* ids('deploy "fast build"'), ["phrase"]);
    assert.deepEqual(yield* ids('deploy"'), []);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: pages without gaps or duplicates at the limit and the byte budget", () =>
  Effect.gen(function* () {
    yield* setup;
    const expected = Array.from({ length: 9 }, (_, index) => `page-${index}`);
    for (const id of expected) {
      yield* addItem(caller, id, "compaction", { summary: `needle ${"\\".repeat(500)}` });
    }
    for (const order of ["asc", "desc"] as const) {
      for (const limit of [3, 10]) {
        const ids = [];
        let cursor: string | undefined;
        for (let page = 0; page < 3; page++) {
          const result = yield* recall(caller, {
            query: "needle",
            order,
            limit,
            ...(cursor !== undefined && { cursor }),
          });
          assert.lengthOf(result.hits, 3);
          ids.push(...result.hits.map(({ itemId }) => itemId));
          cursor = "next" in result ? result.next : undefined;
          assert.equal(cursor !== undefined, page < 2);
        }
        assert.deepEqual(ids, order === "asc" ? expected : [...expected].reverse());
      }
    }
  }).pipe(Effect.provide(database)),
);

it.effect("recall: caps the snippet for a 512-character match", () =>
  Effect.gen(function* () {
    yield* setup;
    const query = "x".repeat(512);
    yield* addItem(caller, "long", "compaction", { summary: `before ${query} after` });
    const { hits } = yield* recall(caller, { query });
    assert.equal(hits[0]?.snippet, `before ${"x".repeat(293)}`);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: matches NUL literally in decoded summaries", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "escape", "compaction", { summary: String.raw`literal \u0000` });
    yield* addItem(caller, "nul", "compaction", { summary: "real \0" });
    const { hits } = yield* recall(caller, { query: "\0" });
    assert.deepEqual(
      hits.map(({ itemId }) => itemId),
      ["nul"],
    );
  }).pipe(Effect.provide(database)),
);

it.effect("recall: does not find an undelivered held user prompt", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('waiting-run', ${caller}, 1, 'pi', 'queued', ${time}, '{}')
    `;
    yield* addItem(caller, "held", "user_message", {
      runId: "waiting-run",
      messageId: "held",
      inputIntent: "queued_turn",
      text: "held needle",
      attachments: [],
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('held', ${caller}, 'waiting-run', 'user', 0, ${time}, ${time}, '{"text":"held needle"}')
    `;
    assert.isEmpty((yield* recall(caller, { query: "held needle" })).hits);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: matches escaped text but never the withheld webhook URL token", () =>
  Effect.gen(function* () {
    yield* setup;
    const payload = yield* addItem(caller, "webhook", "dynamic_tool", {
      toolName: "schedule_task",
      output: {
        text: 'quoted "value"\nnext line',
        url: "https://example.test/api/hooks/task/privateToken123",
      },
    });
    assert.isEmpty((yield* recall(caller, { query: "privateToken123" })).hits);
    const result = yield* recall(caller, { query: '"value"\nnext line' });
    assert.deepEqual(
      result.hits.map(({ itemId }) => itemId),
      ["webhook"],
    );
    assert.include(result.hits[0]?.snippet, "[withheld]");
    assert.notInclude(result.hits[0]?.snippet, "privateToken123");
    const item = yield* decodeItem(payload);
    const shell = liveThreadShell(caller);
    const projection = idleThreadProjection(shell);
    const reader = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          NodeServices.layer,
          ServerSettings.layerTest(),
          Layer.mock(ThreadManagementService)({
            getThreadShell: () => Effect.succeed(shell),
            getProjectThreadRecords: () => Effect.succeed(projection),
            getRunCount: () => Effect.succeed(0),
            getTimelinePage: () =>
              Effect.succeed({
                items: [
                  {
                    position: 0,
                    visibility: "local",
                    sourceThreadId: caller,
                    sourceItemId: item.id,
                    item,
                  },
                ],
                totalItems: 1,
                hasMore: false,
                hasEarlier: false,
              }),
          }),
          Layer.mock(ThreadLaunchService)({}),
          Layer.mock(GitVcsDriver)({}),
          Layer.mock(ProviderRegistry)({}),
          Layer.mock(ProviderAdapterRegistryV2)({}),
          Layer.mock(ScheduledTaskService)({}),
          Layer.mock(ProjectService.ProjectService)({}),
          Layer.mock(SecretRequests)({}),
          Layer.mock(RemoteDelegation)({}),
        ),
      ),
    );
    const page = yield* Effect.flatMap(OrchestratorMcpService.OrchestratorMcpService, (service) =>
      service.readThread(
        {
          environmentId: EnvironmentId.make("recall-test"),
          requestNamespace: "recall-test",
          thread: undefined,
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { threadId: caller, itemId: item.id, view: "activity" },
      ),
    ).pipe(Effect.provide(reader));
    assert.equal(result.hits[0]?.snippet, page.items[0]?.text);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: stops a JSON-key search at the deadline and resumes after the last row", () =>
  Effect.gen(function* () {
    yield* setup;
    for (let index = 0; index < 65; index++) {
      yield* addItem(caller, `item-${index}`, "compaction", {
        summary: index === 0 ? "updatedAt" : "unrelated",
      });
    }
    const clock = yield* Clock.Clock;
    let ticks = 0;
    const result = yield* recall(caller, { query: "updatedAt" }).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillis: Effect.sync(() => (++ticks < 3 ? 0 : 2500)),
      }),
    );
    assert.isEmpty(result.hits);
    assert.isFalse(result.truncated);
    assert.isFalse(result.scannedAll);
    const cursor = "next" in result ? result.next : undefined;
    assert.isDefined(cursor);
    const resumed = yield* recall(caller, { query: "updatedAt", cursor: cursor! });
    assert.deepEqual(
      resumed.hits.map(({ itemId }) => itemId),
      ["item-0"],
    );
    assert.notProperty(resumed, "next");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: finds a deep match in an old tool output larger than 64 KiB", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "old", "dynamic_tool", { output: `${"x".repeat(80_000)}deep needle` });
    const sql = yield* SqlClient;
    yield* sql`
      WITH RECURSIVE positions(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM positions WHERE n < 2050)
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'item-' || n, ${caller}, n, 'dynamic_tool', 'completed', ${time}, '{}' FROM positions
    `;
    const { hits } = yield* recall(caller, { query: "deep needle" });
    assert.equal(hits[0]?.itemId, "old");
    assert.include(hits[0]?.snippet, "deep needle");
    assert.isAbove(hits[0]!.totalChars, 64 * 1024);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: cancels while every reader is still busy", () =>
  withReaderPool(
    Effect.gen(function* () {
      const sql = yield* SqlClient;
      const holders = yield* Effect.forEach([0, 1, 2, 3], () =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const holder = yield* sql
            .withTransaction(
              sql`SELECT 1`.pipe(
                Effect.andThen(Deferred.succeed(held, undefined)),
                Effect.andThen(Effect.never),
              ),
            )
            .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
          yield* Deferred.await(held);
          return holder;
        }),
      );
      const waiting = yield* recall(caller, { query: "needle" }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      assert.isUndefined(waiting.pollUnsafe());
      const cancelled = yield* Fiber.interrupt(waiting).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.yieldNow;
      const cancelledWhileBusy = cancelled.pollUnsafe() !== undefined;
      yield* Effect.forEach(holders, Fiber.interrupt);
      yield* Fiber.join(cancelled);
      assert.isTrue(cancelledWhileBusy);
    }),
  ),
);

it.effect("recall: keeps the permit until cancelled statement cleanup finishes", () =>
  Effect.gen(function* () {
    yield* setup;
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const input = { query: "needle", kind: "tools" } as const;
    let firstStatements = 0;
    const first = yield* recall(caller, input).pipe(
      Effect.provideService(CurrentTransformer, (statement) =>
        Effect.sync(() => ++firstStatements).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Effect.never.pipe(Effect.ensuring(Deferred.await(release)))),
          Effect.as(statement),
        ),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(entered);
    const interrupt = yield* Fiber.interrupt(first).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    let secondEntered = false;
    const second = yield* recall(caller, input).pipe(
      Effect.provideService(CurrentTransformer, (statement) =>
        Effect.sync(() => {
          secondEntered = true;
          return statement;
        }),
      ),
      Effect.forkChild({ startImmediately: true }),
    );
    const enteredBeforeRelease = secondEntered;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(interrupt);
    yield* Fiber.join(second);
    assert.isFalse(enteredBeforeRelease);
    assert.isTrue(secondEntered);
    assert.equal(firstStatements, 1);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: searches tool output across providers", () =>
  Effect.gen(function* () {
    yield* setup;
    for (const provider of ["pi", "claudeAgent", "antigravity"]) {
      yield* addItem(
        caller,
        provider,
        "dynamic_tool",
        { toolName: "Read", input: { path: "notes" }, output: { text: "only-in-output" } },
        provider,
      );
    }
    const acrossProviders = yield* recall(caller, { query: "only-in-output", tool: "read" });
    assert.deepEqual(
      acrossProviders.hits.map((hit) => hit.itemId),
      ["pi", "claudeAgent", "antigravity"],
    );
    assert.isTrue(
      acrossProviders.hits.every((hit) => hit.toolName === "Read" && hit.isError === false),
    );
  }).pipe(Effect.provide(database)),
);

it.effect("recall: stays below the inline tool_call budget with escape-heavy snippets", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* setup;
      for (let index = 0; index < 10; index++) {
        yield* addItem(caller, `large-${index}`, "compaction", {
          summary: `cap needle ${"\\".repeat(500)}`,
        });
      }
      const server = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(toolkit, handlers),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(liveThreadsLayer),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-recall-test-" })),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () =>
              Effect.succeed({
                environmentId: EnvironmentId.make("recall-test"),
                requestNamespace: "recall-test",
                thread: {
                  threadId: caller,
                  providerSessionId: "recall-test",
                  providerInstanceId: ProviderInstanceId.make("pi"),
                },
                client: undefined,
                issuedAt: 1,
                capabilities: new Set(["orchestration"] as const),
              }),
          }),
        ),
      );
      yield* Layer.build(HttpRouter.serve(server, { disableListenLog: true, disableLogger: true }));
      const client = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: "Bearer recall-test",
        "t3-tool-exposure": "deferred-proxy",
      };
      const initialized = yield* client.post("/mcp", {
        headers,
        body: HttpBody.jsonUnsafe({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "probe", version: "1.0.0" },
          },
        }),
      });
      const call = (args: Record<string, string>) =>
        client.post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialized.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.jsonUnsafe({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "tool_call",
              arguments: { name: "t3_vcc_recall", arguments: args },
            },
          }),
        });
      const response = yield* call({ query: "cap needle" });
      const text = yield* response.text;
      const message = text
        .split("\n")
        .find((line) => line.startsWith("data: ") || line.startsWith("{"));
      assert.isDefined(message);
      const rpc = JSON.parse(message!.replace(/^data: /, ""));
      assert.isFalse(rpc.result.isError);
      assert.isTrue(rpc.result.structuredContent.truncated);
      assert.isNotEmpty(rpc.result.structuredContent.hits);
      assert.equal(rpc.result.content[0]?.text, JSON.stringify(rpc.result.structuredContent));
      assert.isBelow(Buffer.byteLength(JSON.stringify(rpc.result)), 8_000);
      const malformed = yield* call({ query: "cap needle", cursor: "not a cursor" });
      assert.match(yield* malformed.text, /invalid_request/);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(database, NodeHttpServer.layerTest))),
);
