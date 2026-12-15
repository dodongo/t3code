import * as Logger from "effect/Logger";
import {
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import { runForkMigrations, sweepForkReportSequences } from "./runForkMigrations.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { checkMigrations, migrationManifest, runMigrations } from "./Migrations.ts";

const upstreamHead = migrationManifest.at(-1)![0];

const verifyUpgrade = (legacy: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const upstreamSchema = (
      sql: SqlClient.SqlClient,
    ) => sql`SELECT type, name, sql FROM sqlite_master
      WHERE substr(tbl_name, 1, 5) <> 'fork_' ORDER BY type, name`;
    const baseline = yield* Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: upstreamHead });
      assert.isTrue((yield* checkMigrations()).hasPending);
      const sql = yield* SqlClient.SqlClient;
      assert.lengthOf(
        yield* sql`SELECT name FROM sqlite_master WHERE substr(name, 1, 5) = 'fork_'`,
        0,
      );
      return yield* upstreamSchema(sql);
    }).pipe(Effect.provide(Layer.fresh(NodeSqliteClient.layer({ filename: ":memory:" }))));
    if (legacy) {
      yield* runMigrations({ toMigrationInclusive: 117 });
      yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN report_sequence INTEGER`;
      yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN report_sequence INTEGER`;
      yield* sql`CREATE TABLE orchestration_v2_followup_ownership (
        owner_task_id TEXT NOT NULL, source_task_id TEXT NOT NULL, handoff_sequence INTEGER NOT NULL,
        PRIMARY KEY (owner_task_id, source_task_id)
      ) WITHOUT ROWID`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (118, 'DelegatedFollowupOwnership')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json, report_sequence)
        VALUES ('message', 'thread', 'assistant', 0, '', '', '{}', 42)`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json, report_sequence)
        VALUES ('item', 'thread', 1, 'dynamic_tool', 'completed', '', '{}', 43)`;
      yield* sql`INSERT INTO orchestration_v2_followup_ownership VALUES ('owner', 'source', 41)`;
    }
    yield* runMigrations();
    assert.deepEqual(yield* upstreamSchema(sql), baseline);
    assert.deepEqual(
      yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 118`,
      migrationManifest
        .filter(([id]) => id >= 118)
        .map(([migration_id, name]) => ({ migration_id, name })),
    );
    assert.deepEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name = 'fork_task_deadlines'`,
      [],
    );
    const ledger = yield* sql`SELECT * FROM fork_sql_migrations`;
    assert.deepEqual(yield* sql`SELECT name FROM fork_sql_migrations`, [
      { name: "DelegatedFollowupOwnership" },
    ]);
    assert.deepEqual(
      yield* sql`SELECT * FROM fork_followup_ownership`,
      legacy ? [{ owner_task_id: "owner", source_task_id: "source", handoff_sequence: 41 }] : [],
    );
    assert.deepEqual(
      yield* sql`SELECT * FROM fork_report_sequences ORDER BY report_sequence`,
      legacy
        ? [
            { message_id: "message", turn_item_id: null, report_sequence: 42 },
            { message_id: null, turn_item_id: "item", report_sequence: 43 },
          ]
        : [],
    );
    assert.isFalse((yield* checkMigrations()).hasPending);
    assert.deepEqual(yield* runMigrations(), []);
    assert.deepEqual(yield* sql`SELECT * FROM fork_sql_migrations`, ledger);
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* sql`PRAGMA legacy_alter_table = ON`;
    yield* sweepForkReportSequences();
    assert.lengthOf(yield* sql`SELECT * FROM fork_report_sequences`, legacy ? 2 : 0);
    for (const [table, key] of [
      ["orchestration_v2_projection_messages", "message_id"],
      ["orchestration_v2_projection_turn_items", "turn_item_id"],
    ] as const) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE replacement AS SELECT * FROM ${sql(table)} WHERE 0`;
          yield* sql`INSERT INTO replacement SELECT * FROM ${sql(table)}`;
          yield* sql`DROP TABLE ${sql(table)}`;
          yield* sweepForkReportSequences();
          yield* sql`ALTER TABLE replacement RENAME TO ${sql(table)}`;
        }),
      );
      yield* sweepForkReportSequences();
      assert.lengthOf(
        yield* sql`SELECT 1 FROM fork_report_sequences WHERE ${sql(key)} IS NOT NULL`,
        legacy ? 1 : 0,
      );
      yield* sql`DELETE FROM ${sql(table)}`;
      yield* sweepForkReportSequences();
      assert.lengthOf(
        yield* sql`SELECT 1 FROM fork_report_sequences WHERE ${sql(key)} IS NOT NULL`,
        0,
      );
    }
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("runMigrations", () => {
  it.effect("accepts databases with the retired delegated deadline migration", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: upstreamHead });
      yield* runForkMigrations();
      yield* sql`CREATE TABLE fork_task_deadlines (
        task_id TEXT PRIMARY KEY NOT NULL,
        deadline_ms INTEGER NOT NULL CHECK (typeof(deadline_ms) = 'integer')
      ) WITHOUT ROWID`;
      yield* sql`INSERT INTO fork_task_deadlines VALUES ('task', 1000)`;
      yield* sql`INSERT INTO fork_sql_migrations VALUES ('DelegatedTaskDeadlines', CURRENT_TIMESTAMP)`;
      assert.isFalse((yield* checkMigrations()).hasPending);
      assert.deepEqual(yield* runMigrations(), []);
      assert.deepEqual(yield* sql`SELECT * FROM fork_task_deadlines`, [
        { task_id: "task", deadline_ms: 1000 },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect.each([upstreamHead - 1, upstreamHead])(
    "refuses unknown fork migrations before writing at upstream migration %i",
    (head) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: head });
        yield* runForkMigrations();
        yield* sql`INSERT INTO fork_sql_migrations VALUES ('FutureFork', CURRENT_TIMESTAMP)`;
        const failure = yield* Effect.flip(runMigrations());
        assert.equal(failure._tag, "MigrationError");
        assert.include(failure.message, "FutureFork");
        assert.deepEqual(yield* sql`SELECT MAX(migration_id) AS head FROM effect_sql_migrations`, [
          { head },
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect.each(["fork-only", "upstream-only", "both", "cleanup-only"] as const)(
    "brackets %s work with desktop migration markers",
    (scenario) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const cleanup = scenario === "cleanup-only";
        if (scenario === "fork-only" || cleanup) {
          yield* runMigrations({ toMigrationInclusive: upstreamHead });
        }
        if (cleanup) {
          yield* sql`ALTER TABLE orchestration_v2_projection_messages ADD COLUMN report_sequence INTEGER`;
          yield* sql`ALTER TABLE orchestration_v2_projection_turn_items ADD COLUMN report_sequence INTEGER`;
          yield* sql`CREATE TABLE orchestration_v2_followup_ownership (
            owner_task_id TEXT, source_task_id TEXT, handoff_sequence INTEGER
          )`;
          yield* sql`UPDATE effect_sql_migrations SET name = 'DelegatedFollowupOwnership' WHERE migration_id = 118`;
        }
        const markers: string[] = [];
        const log = Logger.layer(
          [
            Logger.make(({ message }) => {
              const line = String(message);
              if (
                line === DATABASE_MIGRATIONS_STARTED_MESSAGE ||
                line === DATABASE_MIGRATIONS_FINISHED_MESSAGE
              ) {
                markers.push(line);
              }
            }),
          ],
          { mergeWithExisting: false },
        );
        const options = cleanup
          ? { toMigrationInclusive: 117 }
          : scenario === "upstream-only"
            ? { toMigrationInclusive: upstreamHead }
            : {};
        const ran = yield* runMigrations(options).pipe(Effect.provide(log));
        assert.equal(ran.length > 0, scenario === "upstream-only" || scenario === "both");
        assert.deepEqual(markers, [
          DATABASE_MIGRATIONS_STARTED_MESSAGE,
          DATABASE_MIGRATIONS_FINISHED_MESSAGE,
        ]);
        markers.length = 0;
        yield* runMigrations(options).pipe(Effect.provide(log));
        assert.deepEqual(markers, []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
  it.effect("keeps the upstream schema intact on a fresh database", () => verifyUpgrade(false));
  it.effect("preserves legacy follow-up data and removes side rows with projections", () =>
    verifyUpgrade(true),
  );
});
