import { NodeHttpServer } from "@effect/platform-node";
import { EnvironmentId, ProviderInstanceId, ThreadId, TurnItemId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import { CurrentTransformer } from "effect/sql/Statement";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { recall } from "./query.ts";
import { handlers, toolkit } from "./toolkit.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const projection = ProjectionStore.layer.pipe(Layer.provideMerge(database));
const caller = ThreadId.make("caller");
const modelSelection = { instanceId: "pi", model: "test-model" };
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
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items
      (turn_item_id, thread_id, provider_thread_id, ordinal, type, status, updated_at, payload_json)
    VALUES (${id}, ${thread}, ${provider ?? null}, 0, ${type}, 'completed', ${time}, ${JSON.stringify(body)})
  `;
});

it.effect("recall: scopes messages and returns their activity item identifier", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient;
    for (const thread of [caller, "unrelated"]) {
      const messageId = `message-${thread}`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text)
        VALUES (${messageId}, ${thread}, 'user', 0, ${time}, ${time}, ${JSON.stringify({ text: "raw text" })}, 'shared needle')
      `;
      yield* addItem(thread, `item-${thread}`, "user_message", { messageId });
    }
    const result = yield* recall(caller, { query: "needle", role: "user" });
    assert.deepEqual(result, {
      hits: [
        {
          threadId: caller,
          itemId: "item-caller",
          kind: "user",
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
    assert.deepEqual(
      (yield* recall(caller, { query: "input needle" })).hits.map(({ itemId }) => itemId),
      ["own"],
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${time} WHERE thread_id = ${caller}`;
    assert.isEmpty((yield* recall(caller, { query: "input needle" })).hits);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["command_execution", { input: "pwd", output: "command needle" }, "command needle"],
  ["file_change", { fileName: "notes", diffStr: "diff needle" }, "diff needle"],
  ["file_search", { pattern: "file needle", results: [] }, "file needle"],
  ["web_search", { patterns: ["web needle"], results: [] }, "web needle"],
  ["dynamic_tool", { output: { text: 'quoted "value"\nnext line' } }, '"value"\nnext line'],
] as const)("recall: searches visible %s text", ([type, body, query]) =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, type, type, body);
    assert.deepEqual(
      (yield* recall(caller, { query })).hits.map((hit) => hit.itemId),
      [type],
    );
  }).pipe(Effect.provide(database)),
);

it.effect("recall: searches the oldest item and tool outputs larger than 64 KiB", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient;
    yield* sql`
      WITH RECURSIVE positions(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM positions WHERE n < 2050)
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'item-' || n, ${caller}, n, 'dynamic_tool', 'completed', ${time},
        CASE n WHEN 1 THEN json_object('output', hex(zeroblob(40000)) || 'deep needle') ELSE '{}' END
      FROM positions
    `;
    const result = yield* recall(caller, { query: "deep needle", kind: "tools" });
    assert.deepEqual(
      result.hits.map(({ itemId }) => itemId),
      ["item-1"],
    );
    assert.isAbove(result.hits[0]!.totalChars, 64 * 1024);
    assert.isTrue(result.scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: returns partial hits when its clock passes the deadline", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('caller-hit', ${caller}, 1, 'compaction', 'completed', ${time}, '{"summary":"deadline needle"}'),
             ('parent-hit', 'recall-parent', 1, 'compaction', 'completed', ${time}, '{"summary":"deadline needle"}')
    `;
    const clock = yield* Clock.Clock;
    let ticks = 0;
    const result = yield* recall(caller, {
      query: "deadline needle",
    }).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillis: Effect.sync(() => (++ticks < 3 ? 0 : 2500)),
      }),
    );
    assert.deepEqual(
      result.hits.map(({ itemId }) => itemId),
      ["caller-hit"],
    );
    assert.isFalse(result.scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: keeps the permit until a cancelled statement finishes", () =>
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
          Effect.andThen(Deferred.await(release)),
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

it.effect("recall: activity can expand a hit on a thread forked from a run", () =>
  Effect.gen(function* () {
    yield* setup;
    const sql = yield* SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${caller}`;
    for (const thread of ["origin", caller]) {
      const payload = {
        id: thread,
        projectId: "project",
        title: thread,
        providerInstanceId: "pi",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: thread },
        forkedFrom:
          thread === "origin" ? null : { type: "run", threadId: "origin", runId: "run-origin" },
        createdBy: "user",
        creationSource: "web",
        createdAt: time,
        updatedAt: time,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${thread}, 'project', ${thread}, 'pi', 'full-access', 'default', ${time}, ${time}, ${JSON.stringify(payload)})
      `;
    }
    const id = "fork-local-summary";
    yield* addItem(caller, id, "compaction", {
      id,
      threadId: caller,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      type: "compaction",
      title: "Compaction",
      startedAt: time,
      completedAt: time,
      updatedAt: time,
      driver: null,
      summary: "expandable needle",
    });
    const result = yield* recall(caller, { query: "needle" });
    const hit = result.hits[0];
    assert.isDefined(hit);
    if (hit === undefined) return;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const read = yield* store.getTimelinePage(ThreadId.make(hit.threadId), {
      itemId: TurnItemId.make(hit.itemId),
      view: "activity",
      limit: 1,
    });
    assert.equal(read.items[0]?.sourceItemId, id);
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      VALUES ('run-origin', 'origin', 1, 'pi', 'completed', ${time}, '{}'),
             ('run-after-fork', 'origin', 2, 'pi', 'completed', ${time}, '{}')
    `;
    yield* addItem("origin", "inherited-summary", "compaction", { summary: "fork point needle" });
    yield* addItem("origin", "later-summary", "compaction", { summary: "fork point needle" });
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = 'run-origin' WHERE turn_item_id = 'inherited-summary'`;
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = 'run-after-fork' WHERE turn_item_id = 'later-summary'`;
    yield* addItem("origin", "late-same-run", "compaction", { summary: "fork point needle" });
    yield* sql`
      UPDATE orchestration_v2_projection_turn_items SET run_id = 'run-origin', updated_at = '2026-11-02T00:00:00.000Z'
      WHERE turn_item_id = 'late-same-run'
    `;
    const inherited = yield* recall(caller, { query: "fork point needle" });
    assert.deepEqual(
      inherited.hits.map(({ itemId, threadId }) => ({ itemId, threadId })),
      [{ itemId: "inherited-summary", threadId: "origin" }],
    );
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${time} WHERE thread_id = 'origin'`;
    assert.isEmpty((yield* recall(caller, { query: "fork point needle" })).hits);
  }).pipe(Effect.provide(projection)),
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

it.effect("recall: stays below the inline result budget through tool_call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* setup;
      for (let index = 0; index < 10; index++) {
        yield* addItem(caller, `large-${index}`, "compaction", {
          summary: `cap needle ${"🙂".repeat(500)}`,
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
      const response = yield* client.post("/mcp", {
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
            arguments: { name: "t3_vcc_recall", arguments: { query: "cap needle" } },
          },
        }),
      });
      const text = yield* response.text;
      const message = text
        .split("\n")
        .find((line) => line.startsWith("data: ") || line.startsWith("{"));
      assert.isDefined(message);
      const rpc = JSON.parse(message!.replace(/^data: /, ""));
      assert.isFalse(rpc.result.isError);
      assert.isTrue(rpc.result.structuredContent.truncated);
      assert.isNotEmpty(rpc.result.structuredContent.hits);
      assert.isBelow(Buffer.byteLength(JSON.stringify(rpc.result), "utf8"), 10_000);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(database, NodeHttpServer.layerTest))),
);
