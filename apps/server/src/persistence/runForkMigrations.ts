import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

const followupOwnership = "DelegatedFollowupOwnership";
const completionWatches = "CompletionWatches";
const retiredTaskDeadlines = "DelegatedTaskDeadlines";
const createFollowupTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fork_followup_ownership (
    owner_task_id TEXT NOT NULL,
    source_task_id TEXT NOT NULL,
    handoff_sequence INTEGER NOT NULL,
    PRIMARY KEY (owner_task_id, source_task_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE TABLE fork_report_sequences (
    message_id TEXT UNIQUE,
    turn_item_id TEXT UNIQUE,
    report_sequence INTEGER NOT NULL,
    CHECK ((message_id IS NULL) <> (turn_item_id IS NULL))
  )`;
});
const createCompletionWatchTable = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE fork_completion_watches (
    kind TEXT NOT NULL CHECK (kind IN ('launch', 'send')),
    caller_id TEXT NOT NULL,
    target_environment_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    target_project_id TEXT,
    link TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending', 'delivered', 'dropped')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    next_attempt_at INTEGER NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0,
    finished_at INTEGER,
    reason TEXT,
    PRIMARY KEY (kind, caller_id, target_environment_id, target_id, operation_id)
  ) WITHOUT ROWID`;
  yield* sql`CREATE INDEX fork_completion_watches_pending_idx
    ON fork_completion_watches (next_attempt_at)
    WHERE state = 'pending'`;
  yield* sql`CREATE INDEX fork_completion_watches_finished_idx
    ON fork_completion_watches (finished_at)
    WHERE state <> 'pending'`;
});
const migrations = [
  [followupOwnership, createFollowupTables],
  [completionWatches, createCompletionWatchTable],
] as const;

const createLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS fork_sql_migrations (
    name TEXT PRIMARY KEY NOT NULL,
    created_at TEXT NOT NULL
  ) WITHOUT ROWID`;
});

export function unsupportedForkMigration(names: ReadonlyArray<string>) {
  const unknown = names.find(
    (name) => name !== retiredTaskDeadlines && !migrations.some(([known]) => known === name),
  );
  if (unknown !== undefined) {
    return new Migrator.MigrationError({
      kind: "BadState",
      message: `This T3 Code build does not support fork migration ${unknown}. Start the build that wrote this database or a newer one.`,
    });
  }
}

export const pendingForkMigrations = Effect.fn("pendingForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fork_sql_migrations'`;
  if (ledger.length === 0) return migrations;
  const rows = yield* sql<{ readonly name: string }>`SELECT name FROM fork_sql_migrations`;
  const names = rows.map((row) => row.name);
  const error = unsupportedForkMigration(names);
  if (error) return yield* error;
  return migrations.filter(([name]) => !names.includes(name));
});

export const runForkMigrations = Effect.fn("runForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [name, migrate] of yield* pendingForkMigrations()) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* createLedger;
        const applied = yield* sql`SELECT 1 FROM fork_sql_migrations WHERE name = ${name}`;
        if (applied.length > 0) return;
        yield* migrate;
        yield* sql`INSERT INTO fork_sql_migrations VALUES (${name}, CURRENT_TIMESTAMP)`;
      }),
    );
  }
});

export const reconcileLegacyForkMigration = Effect.fn("reconcileLegacyForkMigration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ledger =
    yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'`;
  if (ledger.length === 0) return;
  const legacy = sql`SELECT 1 FROM effect_sql_migrations WHERE migration_id = 118 AND name = ${followupOwnership}`;
  if ((yield* legacy).length === 0) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if ((yield* legacy).length === 0) return;
      yield* createLedger;
      yield* createFollowupTables;
      yield* sql`INSERT INTO fork_report_sequences (message_id, report_sequence)
      SELECT message_id, report_sequence FROM orchestration_v2_projection_messages WHERE report_sequence IS NOT NULL`;
      yield* sql`INSERT INTO fork_report_sequences (turn_item_id, report_sequence)
      SELECT turn_item_id, report_sequence FROM orchestration_v2_projection_turn_items WHERE report_sequence IS NOT NULL`;
      yield* sql`INSERT INTO fork_followup_ownership (owner_task_id, source_task_id, handoff_sequence)
      SELECT owner_task_id, source_task_id, handoff_sequence FROM orchestration_v2_followup_ownership`;
      yield* sql`DROP TABLE orchestration_v2_followup_ownership`;
      yield* sql`ALTER TABLE orchestration_v2_projection_messages DROP COLUMN report_sequence`;
      yield* sql`ALTER TABLE orchestration_v2_projection_turn_items DROP COLUMN report_sequence`;
      yield* sql`INSERT INTO fork_sql_migrations VALUES (${followupOwnership}, CURRENT_TIMESTAMP)`;
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 118 AND name = ${followupOwnership}`;
    }),
  );
});

export const sweepForkReportSequences = Effect.fn("sweepForkReportSequences")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN (
    'fork_report_sequences', 'orchestration_v2_projection_messages', 'orchestration_v2_projection_turn_items'
  )`;
  if (tables.length !== 3) return;
  const stale = sql`(message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_messages AS messages
    WHERE messages.message_id = fork_report_sequences.message_id
  )) OR (turn_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items AS items
    WHERE items.turn_item_id = fork_report_sequences.turn_item_id
  ))`;
  const rows = yield* sql`SELECT 1 FROM fork_report_sequences WHERE ${stale} LIMIT 1`;
  if (rows.length > 0) yield* sql`DELETE FROM fork_report_sequences WHERE ${stale}`;
});
