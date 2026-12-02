import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import { SqlClient } from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { recall } from "./query.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const projection = ProjectionStore.layer.pipe(Layer.provideMerge(database));
const caller = ThreadId.make("caller");
const modelSelection = { instanceId: "pi", model: "test-model" };
const time = "2026-11-01T00:00:00.000Z";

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
    yield* runMigrations();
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

it.effect("recall: adds ancestors and delegated descendants without adding siblings", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient;
    for (const [thread, parent] of [
      [caller, "parent"],
      ["parent", "grandparent"],
      ["grandparent", null],
      ["child", caller],
      ["sibling", "parent"],
      ["native", caller],
      ["deleted", caller],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${thread}, 'project', ${thread}, 'pi', 'full-access', 'default', ${time}, ${time}, ${JSON.stringify({ lineage: { parentThreadId: parent } })})
      `;
      yield* addItem(thread, `item-${thread}`, "compaction", { summary: "needle" });
    }
    for (const [parent, child, origin] of [
      [caller, "child", "app_owned"],
      ["parent", "sibling", "app_owned"],
      [caller, "native", "provider_native"],
      [caller, "deleted", "app_owned"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status, updated_at, payload_json)
        VALUES (${child}, ${parent}, 'node', 'pi', ${child}, ${origin}, 'completed', ${time}, '{}')
      `;
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${time} WHERE thread_id = 'deleted'`;
    const result = yield* recall(caller, { query: "needle", scope: "lineage", order: "asc" });
    assert.deepEqual(
      result.hits.map((hit) => hit.threadId),
      [caller, "child", "grandparent", "parent"],
    );
  }).pipe(Effect.provide(database)),
);

it.effect("recall: withholds a relative's signing secret but finds the caller's own secret", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient;
    for (const thread of [caller, "parent"]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${thread}, 'project', ${thread}, 'pi', 'full-access', 'default', ${time}, ${time},
          ${JSON.stringify({ lineage: { parentThreadId: thread === caller ? "parent" : null } })})
      `;
      yield* addItem(thread, `webhook-${thread}`, "dynamic_tool", {
        toolName: "scheduled_task_create",
        input: {
          label: "webhook surrounding text",
          schedule: { signature: { secret: `token-${thread}` } },
        },
      });
    }
    assert.lengthOf((yield* recall(caller, { query: "token-caller" })).hits, 1);
    assert.isEmpty((yield* recall(caller, { query: "token-parent", scope: "lineage" })).hits);
    const surrounding = yield* recall(caller, {
      query: "webhook surrounding text",
      scope: "lineage",
    });
    assert.lengthOf(surrounding.hits, 2);
    assert.notInclude(
      surrounding.hits.find((hit) => hit.threadId === "parent")?.snippet,
      "token-parent",
    );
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
    yield* runMigrations();
    yield* addItem(caller, type, type, body);
    assert.deepEqual(
      (yield* recall(caller, { query })).hits.map((hit) => hit.itemId),
      [type],
    );
  }).pipe(Effect.provide(database)),
);

it.effect("recall: searches the oldest item and tool outputs larger than 64 KiB", () =>
  Effect.gen(function* () {
    yield* runMigrations();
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
    yield* runMigrations();
    const sql = yield* SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('caller-hit', ${caller}, 1, 'compaction', 'completed', ${time}, '{"summary":"deadline needle"}'),
             ('parent-hit', 'recall-parent', 1, 'compaction', 'completed', ${time}, '{"summary":"deadline needle"}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
      VALUES (${caller}, 'project', ${caller}, 'pi', 'full-access', 'default', ${time}, ${time}, '{"lineage":{"parentThreadId":"recall-parent"}}'),
             ('recall-parent', 'project', 'parent', 'pi', 'full-access', 'default', ${time}, ${time}, '{}')
    `;
    const clock = yield* Clock.Clock;
    let ticks = 0;
    const result = yield* recall(caller, {
      query: "deadline needle",
      kind: "tools",
      scope: "lineage",
    }).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillis: Effect.sync(() => (++ticks < 4 ? 0 : 2500)),
      }),
    );
    assert.deepEqual(
      result.hits.map(({ itemId }) => itemId),
      ["caller-hit"],
    );
    assert.isFalse(result.scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: concurrent calls enter the search one at a time", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const clock = yield* Clock.Clock;
    const input = { query: "needle", kind: "tools" } as const;
    const first = yield* recall(caller, input).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillis: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(0),
        ),
      }),
      Effect.forkChild,
    );
    yield* Deferred.await(entered);
    let secondEntered = false;
    const second = yield* recall(caller, input).pipe(
      Effect.provideService(Clock.Clock, {
        ...clock,
        currentTimeMillis: Effect.sync(() => {
          secondEntered = true;
          return 0;
        }),
      }),
      Effect.forkChild({ startImmediately: true }),
    );
    assert.isFalse(secondEntered);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    assert.isTrue(secondEntered);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: activity can expand a hit on a thread forked from a run", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient;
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
    const inherited = yield* recall(caller, { query: "fork point needle" });
    assert.deepEqual(
      inherited.hits.map(({ itemId, threadId }) => ({ itemId, threadId })),
      [{ itemId: "inherited-summary", threadId: "origin" }],
    );
  }).pipe(Effect.provide(projection)),
);

it.effect("recall: searches tool output across providers and caps the response", () =>
  Effect.gen(function* () {
    yield* runMigrations();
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
    for (let index = 0; index < 30; index++) {
      yield* addItem(caller, `large-${index}`, "compaction", {
        summary: `cap needle ${"🙂".repeat(500)}`,
      });
    }
    const capped = yield* recall(caller, { query: "cap needle", limit: 30 });
    assert.isTrue(capped.truncated);
    assert.isBelow(capped.hits.length, 30);
    const encoded = JSON.stringify(capped);
    assert.isAtMost(
      Buffer.byteLength(
        JSON.stringify({
          structuredContent: capped,
          content: [{ type: "text", text: encoded }],
        }),
      ),
      10_000,
    );
  }).pipe(Effect.provide(database)),
);
