import type { ThreadId } from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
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
  readonly scope?: "thread" | "lineage";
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
  const deadline = (yield* Clock.currentTimeMillis) + 2_500;
  const ids =
    input.scope !== "lineage"
      ? [threadId]
      : (yield* sql<{ id: string }>`
    WITH RECURSIVE ancestors(id) AS (
      SELECT ${threadId}
      UNION
      SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
      FROM ancestors a CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = a.id
      WHERE json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        AND t.deleted_at IS NULL
      LIMIT 32
    ), children(id) AS (
      SELECT ${threadId}
      UNION
      SELECT s.child_thread_id FROM children c
      CROSS JOIN orchestration_v2_projection_subagents s ON s.thread_id = c.id
      WHERE s.origin = 'app_owned' AND s.child_thread_id IS NOT NULL
      ORDER BY 1 LIMIT 32
    )
    SELECT id FROM ancestors UNION ALL SELECT id FROM children WHERE id NOT IN ancestors LIMIT 32
  `.pipe(readOnly)).map(({ id }) => id);
  const needle = input.query.trim();
  const limit = input.limit ?? 10;
  const ascending = input.order === "asc";
  const direction = ascending ? sql`ASC` : sql`DESC`;
  const rows: HitRow[] = [];
  let scannedAll = true;
  search: for (const id of ids) {
    for (const messages of [true, false]) {
      if (
        messages
          ? input.kind === "tools" || input.tool !== undefined
          : input.kind === "messages" || input.role !== undefined
      )
        continue;
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        scannedAll = false;
        break search;
      }
      const candidates = messages
        ? sql`
        SELECT message_id AS id, thread_id AS threadId, role AS kind, created_at AS time,
          NULL AS toolName, NULL AS isError,
          coalesce(search_text, json_extract(payload_json, '$.text')) AS body
        FROM orchestration_v2_projection_messages
          INDEXED BY orchestration_v2_projection_messages_thread_created_idx
        WHERE thread_id = ${id} AND role IN ('assistant', 'user')
          AND (${input.role ?? null} IS NULL OR role = ${input.role ?? null})
        ORDER BY created_at ${direction}, message_id ${direction}`
        : sql`SELECT turn_item_id AS id, thread_id AS threadId,
            CASE type WHEN 'dynamic_tool' THEN 'tool' ELSE type END AS kind,
            updated_at AS time, json_extract(payload_json, '$.toolName') AS toolName,
            CASE WHEN type = 'dynamic_tool' THEN CASE status WHEN 'failed' THEN 1
              WHEN 'completed' THEN 0 END END AS isError,
            CASE type WHEN 'dynamic_tool' THEN
              coalesce(json_extract(payload_json, '$.input'), '') || char(10) ||
              coalesce(json_extract(payload_json, '$.output'), '')
            WHEN 'compaction' THEN coalesce(json_extract(payload_json, '$.summary'), '')
            ELSE coalesce(json_extract(payload_json, '$.prompt'), '') || char(10) ||
              coalesce(json_extract(payload_json, '$.progress'), '') || char(10) ||
              coalesce(json_extract(payload_json, '$.result'), '') END AS body
          FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
          WHERE thread_id = ${id}
            AND type IN ('dynamic_tool', 'compaction', 'subagent')
            AND (${input.tool ?? null} IS NULL OR (type = 'dynamic_tool'
              AND json_extract(payload_json, '$.toolName') = ${input.tool ?? null} COLLATE NOCASE))
          ORDER BY ordinal ${direction}, turn_item_id ${direction}`;
      rows.push(
        ...(yield* sql<HitRow>`
        WITH matches AS MATERIALIZED (
          SELECT * FROM (
            SELECT *, instr(lower(body), lower(${needle})) AS offset
            FROM (${candidates}) LIMIT -1 OFFSET 0
          ) WHERE offset > 0 LIMIT ${limit + 1}
        ), hits AS MATERIALIZED (
          SELECT threadId, ${
            messages
              ? sql`(          SELECT turn_item_id FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
          WHERE thread_id = ${id} AND type IN ('user_message', 'assistant_message')
            AND json_valid(payload_json) AND json_extract(payload_json, '$.messageId') = matches.id
          ORDER BY ordinal LIMIT 1
        )`
              : sql`id`
          } AS itemId,
            kind, time, toolName, isError,
            substr(body, max(1, offset - 100), 300) AS snippet, length(body) AS totalChars
          FROM matches
        ) SELECT * FROM hits WHERE itemId IS NOT NULL
      `.pipe(readOnly)),
      );
    }
  }
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  rows.sort(
    (a, b) => (ascending ? 1 : -1) * (compare(a.time, b.time) || compare(a.itemId, b.itemId)),
  );
  const hits = [];
  let remaining = 32 * 1024 - 64;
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
  return { hits, truncated: hits.length < rows.length, scannedAll };
}, semaphore.withPermit);
