import type { ThreadId } from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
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

export const recall = Effect.fn("VccRecall.recall")(function* (
  threadId: ThreadId,
  input: RecallInput,
) {
  const sql = yield* SqlClient;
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
  const phrase = `"${needle.replaceAll('"', '""')}"`;
  const limit = input.limit ?? 10;
  const direction = input.order === "asc" ? sql`ASC` : sql`DESC`;
  const messages = input.kind !== "tools" && input.tool === undefined;
  const activity = input.kind !== "messages" && input.role === undefined;
  const hasFts =
    messages &&
    [...needle].length >= 3 &&
    (yield* sql`
    SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
  `.pipe(readOnly)).length > 0;
  const match = sql`instr(lower(body), lower(${needle}))`;
  const messageBody = sql`json_extract(m.payload_json, '$.text')`;
  const messageMatch = sql`instr(lower(${messageBody}), lower(${needle}))`;
  const rows = yield* sql<HitRow>`
    SELECT threadId, itemId, kind, time, toolName, isError,
      substr(body, max(1, offset - 100), 300) AS snippet, length(body) AS totalChars
    FROM (SELECT * FROM (
      SELECT m.thread_id AS threadId, (
        SELECT item.turn_item_id FROM orchestration_v2_projection_turn_items item
          INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
        WHERE item.thread_id = m.thread_id AND item.type IN ('user_message', 'assistant_message')
          AND json_valid(item.payload_json)
          AND json_extract(item.payload_json, '$.messageId') = +m.message_id
        ORDER BY item.ordinal LIMIT 1
      ) AS itemId, m.role AS kind, m.created_at AS time, NULL AS toolName, NULL AS isError,
        ${messageBody} AS body, ${messageMatch} AS offset
      FROM orchestration_v2_projection_messages m
        INDEXED BY orchestration_v2_projection_messages_thread_created_idx
      WHERE ${messages} AND m.thread_id IN ${sql.in(ids)} AND m.role IN ('user', 'assistant')
        AND (${input.role ?? null} IS NULL OR m.role = ${input.role ?? null})
        AND (${messageMatch} > 0 ${
          hasFts
            ? sql`OR EXISTS (
          SELECT 1 FROM orchestration_v2_message_search
          WHERE rowid = m.rowid AND orchestration_v2_message_search MATCH ${phrase}
        )`
            : sql``
        })
      UNION ALL
      SELECT threadId, itemId, kind, time, toolName, isError, body, ${match} AS offset
      FROM (
        SELECT thread_id AS threadId, turn_item_id AS itemId,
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
          INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
        WHERE ${activity} AND thread_id IN ${sql.in(ids)}
          AND type IN ('dynamic_tool', 'compaction', 'subagent')
          AND (${input.tool ?? null} IS NULL OR (type = 'dynamic_tool'
            AND json_extract(payload_json, '$.toolName') = ${input.tool ?? null} COLLATE NOCASE))
      ) WHERE ${match} > 0
    ) WHERE itemId IS NOT NULL
    ORDER BY time ${direction}, itemId ${direction} LIMIT ${limit + 1})
    ORDER BY time ${direction}, itemId ${direction}
  `.pipe(readOnly);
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
  return { hits, truncated: hits.length < rows.length };
});
