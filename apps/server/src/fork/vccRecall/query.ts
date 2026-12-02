import type { ThreadId } from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Semaphore from "effect/Semaphore";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { SqlClient } from "effect/sql/SqlClient";

const encodeHit = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface RecallInput {
  readonly query: string;
  readonly kind?: "all" | "messages" | "tools";
  readonly role?: "user" | "assistant";
  readonly tool?: string;
  readonly limit?: number;
  readonly order?: "desc" | "asc";
}

interface HitRow {
  readonly threadId: string;
  readonly itemId: string;
  readonly kind: "user" | "assistant" | "tool" | "compaction" | "subagent";
  readonly time: string;
  readonly toolName: string | null;
  readonly isError: 0 | 1 | null;
  readonly snippet: string;
  readonly totalChars: number;
}

const semaphore = Semaphore.makeUnsafe(1);

export const recall = Effect.fn("VccRecall.recall")(function* (
  threadId: ThreadId,
  input: RecallInput,
) {
  const sql = yield* SqlClient;
  const visible = sql`EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads
    WHERE thread_id = ${threadId} AND deleted_at IS NULL
  ) AND (run_id IS NULL OR run_id NOT IN (
    SELECT run_id FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND status = 'rolled_back'
  ))`;
  const needle = input.query.trim();
  const match = sql`instr(lower(body), lower(${needle}))`;
  const offset = [...needle].some(
    (character) => character === '"' || character === "\\" || character.charCodeAt(0) < 32,
  )
    ? sql`coalesce(nullif(${match}, 0), instr(lower(body), lower(substr(json_quote(${needle}), 2, length(json_quote(${needle})) - 2))))`
    : match;
  const limit = input.limit ?? 10;
  const ascending = input.order === "asc";
  const direction = ascending ? sql`ASC` : sql`DESC`;
  const rows: HitRow[] = [];
  for (const messages of [false, true]) {
    if (
      messages
        ? input.kind === "tools" || input.tool !== undefined
        : input.kind === "messages" || input.role !== undefined
    )
      continue;
    const candidates = messages
      ? sql`
        SELECT message_id AS id, thread_id AS threadId, role AS kind, created_at AS time,
          NULL AS toolName, NULL AS isError,
          coalesce(search_text, json_extract(payload_json, '$.text')) AS body
        FROM orchestration_v2_projection_messages
          INDEXED BY orchestration_v2_projection_messages_thread_created_idx
        WHERE thread_id = ${threadId} AND ${visible} AND role IN ('assistant', 'user')
          AND (${input.role ?? null} IS NULL OR role = ${input.role ?? null})
        ORDER BY created_at ${direction}, message_id ${direction}`
      : sql`SELECT turn_item_id AS id, thread_id AS threadId,
            CASE WHEN type IN ('compaction', 'subagent') THEN type ELSE 'tool' END AS kind,
            updated_at AS time, json_extract(payload_json, '$.toolName') AS toolName,
            CASE WHEN type = 'dynamic_tool' THEN CASE status WHEN 'failed' THEN 1
              WHEN 'completed' THEN 0 END END AS isError,
            CASE type WHEN 'dynamic_tool' THEN
              coalesce(json_extract(payload_json, '$.toolName'), '') || char(10) ||
              coalesce(json_extract(payload_json, '$.input'), '') || char(10) ||
              coalesce(json_extract(payload_json, '$.output'), '')
            WHEN 'command_execution' THEN '$ ' || coalesce(json_extract(payload_json, '$.input'), '') || char(10) ||
              coalesce(json_extract(payload_json, '$.output'), '')
            WHEN 'file_change' THEN coalesce(json_extract(payload_json, '$.fileName'), '') || char(10) ||
              CASE WHEN json_type(payload_json, '$.additions') IS NOT NULL OR json_type(payload_json, '$.deletions') IS NOT NULL
                THEN printf('+%d -%d', json_extract(payload_json, '$.additions'), json_extract(payload_json, '$.deletions')) || char(10)
                ELSE '' END || coalesce(json_extract(payload_json, '$.diffStr'), json_extract(payload_json, '$.newStr'), '')
            WHEN 'file_search' THEN json_object('pattern', payload_json -> '$.pattern', 'results', payload_json -> '$.results')
            WHEN 'web_search' THEN json_object('patterns', payload_json -> '$.patterns', 'results', payload_json -> '$.results')
            WHEN 'compaction' THEN json_extract(payload_json, '$.summary')
            ELSE coalesce(json_extract(payload_json, '$.result'), json_extract(payload_json, '$.progress'),
              json_extract(payload_json, '$.prompt')) END AS body
          FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
          WHERE thread_id = ${threadId} AND ${visible}
            AND type IN ('dynamic_tool', 'compaction', 'subagent', 'command_execution', 'file_change', 'file_search', 'web_search')
            AND (${input.tool ?? null} IS NULL OR (type = 'dynamic_tool'
              AND json_extract(payload_json, '$.toolName') = ${input.tool ?? null} COLLATE NOCASE))
          ORDER BY ordinal ${direction}, turn_item_id ${direction}`;
    rows.push(
      ...(yield* sql<HitRow>`
        WITH matches AS MATERIALIZED (
          SELECT * FROM (
            SELECT *, ${offset} AS offset
            FROM (${candidates}) LIMIT -1 OFFSET 0
          ) WHERE offset > 0 LIMIT ${limit + 1}
        ), hits AS MATERIALIZED (
          SELECT threadId, ${
            messages
              ? sql`(          SELECT turn_item_id FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
          WHERE thread_id = ${threadId} AND type IN ('user_message', 'assistant_message')
            AND json_valid(payload_json) AND json_extract(payload_json, '$.messageId') = matches.id
          ORDER BY ordinal LIMIT 1
        )`
              : sql`id`
          } AS itemId,
            kind, time, toolName, isError,
            substr(body, max(1, offset - 100), 300) AS snippet, length(body) AS totalChars
          FROM matches
        ) SELECT * FROM hits WHERE itemId IS NOT NULL
      `.pipe(readOnly, Effect.uninterruptible)),
    );
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  rows.sort(
    (a, b) => (ascending ? 1 : -1) * (compare(a.time, b.time) || compare(a.itemId, b.itemId)),
  );
  const hits = [];
  let remaining = 4_000 - 64;
  for (const { toolName, isError, ...row } of rows.slice(0, limit)) {
    const hit = {
      ...row,
      ...(toolName === null ? {} : { toolName }),
      ...(isError === null ? {} : { isError: isError === 1 }),
    };
    remaining -= Buffer.byteLength(yield* encodeHit(hit)) + 1;
    if (remaining < 0) break;
    hits.push(hit);
  }
  return { hits, truncated: hits.length < rows.length };
}, semaphore.withPermit);
