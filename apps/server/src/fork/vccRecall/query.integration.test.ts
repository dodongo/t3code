import * as NodeServices from "@effect/platform-node/NodeServices";
import { NodeHttpServer } from "@effect/platform-node";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { CurrentTransformer } from "effect/sql/Statement";
import { HttpBody, HttpClient, HttpRouter } from "effect/http";
import * as ServerConfig from "../../config.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { liveThreadsLayer } from "../../mcp/McpToolAccess.testkit.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { handlers, toolkit } from "./toolkit.ts";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Deferred from "effect/Deferred";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql/SqlClient";
import { runMigrations } from "../../persistence/Migrations.ts";
import { JqLimits, runJq } from "./jq.ts";
import { recall } from "./query.ts";

const database = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeServices.layer,
);
const withReaderPool = <A, E, R>(effect: Effect.Effect<A, E, R | SqlClient>) =>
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

it.effect("recall: projects visible caller items with the documented shape", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "match", "dynamic_tool", { toolName: "read", output: "NEEDLE" });
    yield* addItem(caller, "miss", "compaction", { summary: "different" });
    yield* addItem("elsewhere", "other", "compaction", { summary: "needle" });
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
      text: "needle",
      attachments: [],
    });
    const result = yield* recall(caller, {
      filter:
        'select((.text // "") | ascii_downcase | contains("needle")) | {itemId, ordinal, harness, kind, toolName, isError, time, text: (.text | type)}',
    });
    assert.deepEqual(result.results, [
      {
        itemId: "match",
        ordinal: 0,
        kind: "dynamic_tool",
        harness: null,
        toolName: "read",
        isError: false,
        time,
        text: "string",
      },
    ]);
    assert.isTrue(result.scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: pages atomic output groups in both orders and skips an oversized group", () =>
  Effect.gen(function* () {
    yield* setup;
    for (const id of ["a", "b", "c", "d", "e", "f", "oversized"]) {
      yield* addItem(caller, id, "compaction", { summary: id });
    }
    const filter = 'if .itemId == "oversized" then "x" * 10000 else .itemId, ("x" * 1700) end';
    for (const order of ["asc", "desc"] as const) {
      let cursor: string | undefined;
      const ids: string[] = [];
      for (let page = 0; page < 3; page++) {
        const result = yield* recall(caller, { filter, order, ...(cursor && { cursor }) });
        assert.lengthOf(result.results, 4);
        ids.push(
          ...result.results.filter((x): x is string => typeof x === "string" && x.length === 1),
        );
        assert.isTrue(result.truncated === (page < 2 || order === "asc"));
        cursor = "next" in result ? result.next : undefined;
        assert.equal(cursor !== undefined, page < 2);
      }
      assert.deepEqual(
        ids,
        order === "asc" ? ["a", "b", "c", "d", "e", "f"] : ["f", "e", "d", "c", "b", "a"],
      );
    }
  }).pipe(Effect.provide(database)),
);

it.effect("recall: isolates jq input and preserves values before per-item errors", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "first" });
    yield* addItem(caller, "b", "compaction", { summary: "second" });
    const result = yield* recall(caller, {
      filter: '(.itemId, $ENV, env), (if .itemId == "b" then input else inputs end) # trailing',
    });
    assert.deepEqual(result.results, ["b", {}, {}, "a", {}, {}]);
    assert.deepEqual("errors" in result ? result.errors : undefined, {
      first: "input is not available",
      count: 2,
    });
    assert.isTrue(result.scannedAll);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: rejects invalid, importing, including, and early-exiting filters", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "first" });
    for (const filter of [
      ". |",
      'import "foo" as $x; $x',
      'include "foo"; .',
      "halt",
      "halt_error(7)",
    ]) {
      const failure = yield* Effect.flip(recall(caller, { filter }));
      assert.propertyVal(failure, "code", "invalid_request");
      assert.match(String(failure.message), /jq: error|jq filter exited/);
    }
    const failure = yield* Effect.flip(recall(caller, { filter: ".", cursor: "bad" }));
    assert.propertyVal(failure, "code", "invalid_request");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: reports missing jq", () =>
  Effect.gen(function* () {
    yield* setup;
    const failure = yield* Effect.flip(recall(caller, { filter: "." })).pipe(
      Effect.provideService(SpawnExecutableResolution, async () => undefined),
    );
    assert.match(failure.message, /jq was not found/);
  }).pipe(Effect.provide(database)),
);

it.live("recall: resumes after a deadline and rejects an unfinished first item", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "slow" });
    yield* addItem(caller, "b", "compaction", { summary: "fast" });
    const filter = 'if .itemId == "b" then .itemId else range(1e12) end';
    const result = yield* recall(caller, { filter });
    assert.deepEqual(result.results, ["b"]);
    assert.isFalse(result.scannedAll);
    const cursor = "next" in result ? result.next : undefined;
    assert.isDefined(cursor);
    const failure = yield* Effect.flip(recall(caller, { filter, cursor: cursor! }));
    assert.match(failure.message, /too slow/);
  }).pipe(
    Effect.provideService(JqLimits, { deadlineMs: 150, rssKiB: 512 * 1024 }),
    Effect.provide(database),
  ),
);

it.live("recall: rejects excessive memory and interrupts active filters", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "memory" });
    const failure = yield* Effect.flip(
      recall(caller, { filter: "[range(900000)] | (length, range(1e12))" }),
    );
    assert.match(failure.message, /too much memory/);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
    const observed = ChildProcessSpawner.make((command) =>
      spawner
        .spawn(command)
        .pipe(
          Effect.tap((child) =>
            command._tag === "StandardCommand" &&
            (command.command === "/bin/ps" || command.args.includes("-n"))
              ? Effect.void
              : Deferred.succeed(spawned, child),
          ),
        ),
    );
    const fiber = yield* Effect.forkChild(
      recall(caller, { filter: "range(1e12)" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observed),
      ),
    );
    const child = yield* Deferred.await(spawned);
    yield* Fiber.interrupt(fiber);
    yield* child.exitCode.pipe(Effect.exit);
    assert.deepEqual((yield* recall(caller, { filter: ".itemId" })).results, ["a"]);
  }).pipe(
    Effect.provideService(JqLimits, { deadlineMs: 1_000, rssKiB: 8 * 1024 }),
    Effect.provide(database),
  ),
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
    assert.deepEqual((yield* recall(caller, { filter: ".itemId" })).results, ["own"]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${time} WHERE thread_id = ${caller}`;
    assert.isEmpty((yield* recall(caller, { filter: ".itemId" })).results);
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
    const cursor = Buffer.from(JSON.stringify([2, "desc", row!.ordinal, row!.rowid])).toString(
      "base64url",
    );
    const failure = yield* Effect.flip(recall(caller, { filter: ".itemId", cursor }));
    assert.propertyVal(failure, "code", "invalid_request");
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
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const observed = ChildProcessSpawner.make((command) =>
        Deferred.succeed(scannedVisibility, undefined).pipe(
          Effect.andThen(Fiber.join(write)),
          Effect.orDie,
          Effect.andThen(spawner.spawn(command)),
        ),
      );
      const first = yield* recall(caller, { filter: ".itemId" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observed),
      );
      assert.isEmpty(first.results);
      assert.deepEqual((yield* recall(caller, { filter: ".itemId" })).results, ["late-summary"]);
    }),
  ),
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
      const waiting = yield* recall(caller, { filter: ".itemId" }).pipe(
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
    const input = { filter: ".itemId" } as const;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
    const observed = ChildProcessSpawner.make((command) =>
      spawner
        .spawn(command)
        .pipe(
          Effect.tap((child) =>
            command._tag === "StandardCommand" &&
            (command.command === "/bin/ps" || command.args.includes("-n"))
              ? Effect.void
              : Deferred.succeed(spawned, child),
          ),
        ),
    );
    const first = yield* recall(caller, input).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observed),
      Effect.provideService(CurrentTransformer, (statement) =>
        statement.compile()[0].includes("LIMIT 64")
          ? Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never.pipe(Effect.ensuring(Deferred.await(release)))),
            )
          : Effect.succeed(statement),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(entered);
    const child = yield* Deferred.await(spawned);
    const runningBeforeCancellation = yield* child.isRunning;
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
    assert.isTrue(runningBeforeCancellation);
    assert.isFalse(yield* child.isRunning);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: never exposes a withheld webhook token in text", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "webhook", "dynamic_tool", {
      toolName: "schedule_task",
      output: { url: "https://example.test/api/hooks/task/privateToken123" },
    });
    const { results } = yield* recall(caller, { filter: ".text" });
    assert.lengthOf(results, 1);
    assert.include(String(results[0]), "[withheld]");
    assert.notInclude(String(results[0]), "privateToken123");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: repairs lone surrogates in stored item text", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "a", "compaction", { summary: "first" });
    yield* addItem(caller, "b", "compaction", { summary: "middle\ud83d", "k\ud83d": "v" });
    yield* addItem(caller, "c", "compaction", { summary: "last" });
    assert.deepEqual((yield* recall(caller, { filter: ".text" })).results, [
      "last",
      "middle�",
      "first",
    ]);
    assert.deepEqual((yield* recall(caller, { filter: ".itemId" })).results, ["c", "b", "a"]);
  }).pipe(Effect.provide(database)),
);

it.effect("jq recall: repairs nested input keys and values before encoding", () =>
  Effect.gen(function* () {
    const result = yield* runJq(
      ".nested[0]",
      () => {},
      (evaluate) => evaluate("cursor", { nested: [{ "k\ud83d": "v\ud83d" }] }),
    );
    assert.deepEqual(result.results, [{ "k�": "v�" }]);
  }).pipe(Effect.provide(database)),
);

it.effect("jq recall: keeps a result whose jq escapes exceed the reply budget", () =>
  Effect.gen(function* () {
    const text = "\u007f".repeat(1_500);
    const result = yield* runJq(
      ".text",
      () => {},
      (evaluate) => evaluate("cursor", { text }),
    );
    assert.deepEqual(result.results, [text]);
  }).pipe(Effect.provide(database)),
);

it.effect("jq recall: rejects a filter that is not well-formed Unicode", () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(
      runJq(
        '"\ud83d"',
        () => {},
        (evaluate) => evaluate("cursor", {}),
      ),
    );
    assert.equal(failure.message, "jq filter must be well-formed Unicode.");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: searches full text beyond 64 KiB and skips a group with a 4 KiB item ID", () =>
  Effect.gen(function* () {
    yield* setup;
    const longId = "z".repeat(4178);
    yield* addItem(caller, "old", "dynamic_tool", { output: `${"x".repeat(80_000)}deep needle` });
    yield* addItem(caller, longId, "dynamic_tool", { output: "deep needle" });
    const filter = 'select((.text // "") | contains("deep needle")) | .itemId';
    const result = yield* recall(caller, { filter });
    assert.deepEqual(result.results, ["old"]);
    assert.isTrue(result.truncated);
    assert.isTrue(result.scannedAll);
    assert.notProperty(result, "next");
    assert.deepEqual(
      (yield* recall(caller, { filter: "select(.itemId | length > 4000) | .itemId | length" }))
        .results,
      [4178],
    );
  }).pipe(Effect.provide(database)),
);

it.effect(
  "recall: stays below the inline tool_call budget with escape-heavy results, errors, and a cursor",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* setup;
        for (let index = 0; index < 10; index++) {
          yield* addItem(caller, `large-${index}`, "compaction", {
            summary: "\\".repeat(1190),
          });
        }
        yield* addItem(caller, "large-z", "compaction", { summary: "\\".repeat(800) });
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
        yield* Layer.build(
          HttpRouter.serve(server, { disableListenLog: true, disableLogger: true }),
        );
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
        const response = yield* call({
          filter: 'if .itemId == "large-z" then error(.text) else .text end',
        });
        const text = yield* response.text;
        const message = text
          .split("\n")
          .find((line) => line.startsWith("data: ") || line.startsWith("{"));
        assert.isDefined(message);
        const rpc = JSON.parse(message!.replace(/^data: /, ""));
        assert.isFalse(rpc.result.isError);
        assert.isTrue(rpc.result.structuredContent.truncated);
        assert.lengthOf(rpc.result.structuredContent.results, 1);
        assert.isString(rpc.result.structuredContent.next);
        assert.equal(rpc.result.structuredContent.errors.count, 1);
        assert.lengthOf(rpc.result.structuredContent.errors.first, 70);
        assert.isAbove(Buffer.byteLength(JSON.stringify(rpc.result)), 7_500);
        assert.equal(rpc.result.content[0]?.text, JSON.stringify(rpc.result.structuredContent));
        assert.isBelow(Buffer.byteLength(JSON.stringify(rpc.result)), 8_000);
        const fatal = yield* call({
          filter: '("jq: error: " + ("\u0001" * 2047)) | halt_error(1)',
        });
        const fatalText = yield* fatal.text;
        const fatalMessage = fatalText
          .split("\n")
          .find((line) => line.startsWith("data: ") || line.startsWith("{"));
        assert.isDefined(fatalMessage);
        const fatalRpc = JSON.parse(fatalMessage!.replace(/^data: /, ""));
        assert.include(JSON.stringify(fatalRpc.result), "jq: error:");
        assert.notInclude(JSON.stringify(fatalRpc.result), "\\u0001");
        assert.isAtMost(Buffer.byteLength(JSON.stringify(fatalRpc.result)), 8_000);
        const boundary = yield* call({
          filter: '("jq: error: " + ("x" * 288) + "😀") | halt_error(1)',
        });
        const boundaryText = yield* boundary.text;
        const boundaryMessage = boundaryText
          .split("\n")
          .find((line) => line.startsWith("data: ") || line.startsWith("{"));
        assert.isDefined(boundaryMessage);
        const boundaryRpc = JSON.parse(boundaryMessage!.replace(/^data: /, ""));
        const serialized = JSON.stringify(boundaryRpc.result);
        assert.include(serialized, `jq: error: ${"x".repeat(288)}`);
        assert.notMatch(serialized, /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/u);
        const malformed = yield* call({ filter: ".itemId", cursor: "not a cursor" });
        assert.match(yield* malformed.text, /invalid_request/);
        const oversized = yield* call({ filter: ".itemId", cursor: "a".repeat(129) });
        assert.match(yield* oversized.text, /Recall cursor is too long/);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(database, NodeHttpServer.layerTest))),
);

it.effect("recall: rejects wrapper escapes and accepts complete jq expressions", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "first" });
    yield* addItem(caller, "two", "compaction", { summary: "second" });
    for (const filter of [
      ".) | input | (.",
      ".) | [$__seq], [$__seq + 5] | (.",
      "$__seq",
      "[$__seq]",
      'empty; "hi" | halt_error(1) | def __z: 1',
    ]) {
      const error = yield* Effect.flip(recall(caller, { filter }));
      assert.propertyVal(error, "code", "invalid_request");
      assert.match(error.message, /^jq: error:/);
    }
    const { results } = yield* recall(caller, {
      filter: 'def f: .itemId; f, ") | input | (" # trailing comment',
    });
    assert.deepEqual(results, ["two", ") | input | (", "one", ") | input | ("]);
  }).pipe(Effect.provide(database)),
);

it.effect("recall: reports 40,000-digit decimals as lossy and keeps the page", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "first" });
    const result = yield* recall(caller, {
      filter: '"kept", (range(10) | "1." + "0" * 40000 + "1" | tonumber)',
    });
    assert.isTrue(result.scannedAll);
    assert.deepEqual(result.results, ["kept"]);
    assert.deepEqual(result.errors, {
      first: "jq returned a number that cannot round-trip through JSON.",
      count: 1,
    });
  }).pipe(Effect.provide(database)),
);

it.effect("recall: hides input line numbers, caps diagnostics and rejects lossy numbers", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "first" });
    const position = yield* recall(caller, { filter: "input_line_number" });
    assert.deepEqual(position.results, []);
    assert.deepEqual(position.errors, { first: "input_line_number is not available", count: 1 });
    const clock = yield* recall(caller, { filter: "now" });
    assert.deepEqual(clock.results, []);
    assert.deepEqual(clock.errors, {
      first: "now is not available; filter on .time instead",
      count: 1,
    });
    const deep = yield* recall(caller, {
      filter: '"kept", reduce range(10001) as $x (1; [.])',
    });
    assert.deepEqual(deep.results, ["kept"]);
    assert.deepEqual(deep.errors, { first: "jq could not print this value as JSON.", count: 1 });
    const long = yield* recall(caller, { filter: '"kept", error("x" * 8192)' });
    assert.deepEqual(long.results, ["kept"]);
    assert.deepEqual(long.errors, { first: "x".repeat(70), count: 1 });
    const numeric = yield* recall(caller, {
      filter: '"9007199254740993", 9007199254740992, {value: 9007199254740993}, "kept"',
    });
    assert.deepEqual(numeric.results, ["9007199254740993", 9007199254740992, "kept"]);
    const boundary = yield* recall(caller, { filter: '"kept", error(("x" * 69) + "😀")' });
    const boundaryReply = JSON.parse(JSON.stringify(boundary));
    assert.deepEqual(boundaryReply.results, ["kept"]);
    assert.deepEqual(boundaryReply.errors, { first: `${"x".repeat(69)} `, count: 1 });
    assert.notMatch(boundaryReply.errors.first, /\p{Cs}/u);
    const exact = yield* recall(caller, { filter: "1.2300, 1 / 100000" });
    assert.deepEqual(exact.results, [1.23, 0.00001]);
    assert.notProperty(exact, "errors");
    const overflow = yield* recall(caller, { filter: '"kept", 1e1000' });
    assert.deepEqual(overflow.results, ["kept"]);
    assert.deepEqual(overflow.errors, {
      first: "jq returned a number that cannot round-trip through JSON.",
      count: 1,
    });
    assert.deepEqual(numeric.errors, {
      first: "jq returned a number that cannot round-trip through JSON.",
      count: 1,
    });
  }).pipe(Effect.provide(database)),
);

it.effect("recall: the deadline includes executable resolution", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "first" });
    const resolve = yield* SpawnExecutableResolution;
    let entered!: () => void;
    const resolving = new Promise<void>((signal) => {
      entered = signal;
    });
    let release!: () => void;
    const wait = new Promise<void>((signal) => {
      release = signal;
    });
    const task = yield* recall(caller, { filter: ".itemId" }).pipe(
      Effect.provideService(SpawnExecutableResolution, async (...args) => {
        entered();
        await wait;
        return resolve(...args);
      }),
      Effect.flip,
      Effect.forkChild,
    );
    yield* Effect.promise(() => resolving);
    yield* TestClock.adjust("80 millis");
    const completedBeforeResolution = task.pollUnsafe() !== undefined;
    yield* TestClock.adjust("140 millis");
    release();
    assert.isTrue(completedBeforeResolution);
    assert.match((yield* Fiber.join(task)).message, /too slow/);
  }).pipe(
    Effect.provideService(JqLimits, { deadlineMs: 80, rssKiB: 512 * 1024 }),
    Effect.provide(database),
  ),
);

it.effect("recall: rejects a cursor made for the opposite order", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "one" });
    yield* addItem(caller, "two", "compaction", { summary: "two" });
    const filter = ' .itemId + ("x" * 2500) ';
    const page = yield* recall(caller, { filter });
    assert.isDefined(page.next);
    const error = yield* Effect.flip(recall(caller, { filter, order: "asc", cursor: page.next! }));
    assert.propertyVal(error, "code", "invalid_request");
    assert.equal(error.message, "Invalid recall cursor.");
  }).pipe(Effect.provide(database)),
);

it.effect("recall: skips an overflowing stream and resumes at the next item marker", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "one" });
    yield* addItem(caller, "two", "compaction", { summary: "two" });
    const filter = 'if .itemId == "two" then range(100000) else .itemId end';
    assert.deepEqual(yield* recall(caller, { filter }), {
      results: ["one"],
      truncated: true,
      scannedAll: true,
    });
  }).pipe(Effect.provide(database)),
);

it.effect("recall: starts the deadline only after acquiring the permit", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "one" });
    const resolve = yield* SpawnExecutableResolution;
    let entered!: () => void;
    const resolving = new Promise<void>((signal) => {
      entered = signal;
    });
    let release!: () => void;
    const wait = new Promise<void>((signal) => {
      release = signal;
    });
    const first = yield* recall(caller, { filter: ".itemId" }).pipe(
      Effect.provideService(SpawnExecutableResolution, async (...args) => {
        entered();
        await wait;
        return resolve(...args);
      }),
      Effect.forkChild,
    );
    yield* Effect.promise(() => resolving);
    const second = yield* recall(caller, { filter: ".itemId" }).pipe(
      Effect.provideService(JqLimits, { deadlineMs: 80, rssKiB: 512 * 1024 }),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("100 millis");
    release();
    assert.deepEqual((yield* Fiber.join(first)).results, ["one"]);
    assert.deepEqual((yield* Fiber.join(second)).results, ["one"]);
  }).pipe(Effect.provide(database)),
);

it.live("recall: fails closed when a running jq cannot be sampled", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "one" });
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;
    for (const script of [
      "printf 1024; exit 1",
      "exit 0",
      "printf invalid",
      "exec /bin/sleep 30",
    ]) {
      const sampler = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
      const spawner = ChildProcessSpawner.make((command) =>
        real
          .spawn(
            command._tag === "StandardCommand" && command.command === "/bin/ps"
              ? ChildProcess.make("/bin/sh", ["-c", script], { killSignal: "SIGKILL" })
              : command,
          )
          .pipe(
            Effect.tap((child) =>
              command._tag === "StandardCommand" && command.command === "/bin/ps"
                ? Deferred.succeed(sampler, child)
                : Effect.void,
            ),
          ),
      );
      const error = yield* Effect.flip(recall(caller, { filter: "range(1e12)" })).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.propertyVal(error, "code", "orchestration_error");
      assert.match(error.message, /Could not measure jq memory/);
      const sampled = yield* Deferred.await(sampler);
      assert.isFalse(yield* sampled.isRunning);
    }
  }).pipe(Effect.provide(database)),
);

it.effect("recall: a fast filter does not sample memory", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* addItem(caller, "one", "compaction", { summary: "one" });
    const real = yield* ChildProcessSpawner.ChildProcessSpawner;
    let samples = 0;
    const spawner = ChildProcessSpawner.make((command) => {
      if (command._tag === "StandardCommand" && command.command === "/bin/ps") samples++;
      return real.spawn(command);
    });
    const result = yield* recall(caller, { filter: ".itemId" }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    assert.deepEqual(result.results, ["one"]);
    assert.equal(samples, 0);
  }).pipe(Effect.provide(database)),
);
