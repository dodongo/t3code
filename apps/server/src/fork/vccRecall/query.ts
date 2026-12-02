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

const candidateLimit = 2_048;
const sourceByteLimit = 4 * 1024 * 1024;
const payloadLimit = 32 * 1024;
const batchSize = 16;

interface Candidate {
  readonly id: string;
  readonly threadId: string;
  readonly time: string;
  readonly bytes: number;
  readonly kind: string;
}

interface BodyRow extends Omit<HitRow, "snippet" | "totalChars"> {
  readonly id: string;
  readonly body: string;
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
  const needle = input.query.trim().toLowerCase();
  const limit = input.limit ?? 10;
  const ascending = input.order === "asc";
  const direction = ascending ? sql`ASC` : sql`DESC`;
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const byTime = (a: { time: string; id: string }, b: { time: string; id: string }) =>
    (ascending ? 1 : -1) * (compare(a.time, b.time) || compare(a.id, b.id));
  const includeMessages = input.kind !== "tools" && input.tool === undefined;
  const includeActivity = input.kind !== "messages" && input.role === undefined;
  const perThread = Math.floor(candidateLimit / ids.length);
  let scannedAll = true;
  const rows: HitRow[] = [];
  for (const source of ["messages", "activity"] as const) {
    if (source === "messages" ? !includeMessages : !includeActivity) continue;
    const candidates: Candidate[] = [];
    for (const id of ids) {
      const window = yield* (
        source === "messages"
          ? sql<Candidate>`
          SELECT message_id AS id, thread_id AS threadId, created_at AS time, role AS kind,
            octet_length(payload_json) + coalesce(octet_length(search_text), 0) AS bytes
          FROM orchestration_v2_projection_messages
            INDEXED BY orchestration_v2_projection_messages_thread_created_idx
          WHERE thread_id = ${id}
          ORDER BY created_at ${direction}, message_id ${direction} LIMIT ${perThread + 1}`
          : sql<Candidate>`
          SELECT turn_item_id AS id, thread_id AS threadId, updated_at AS time, type AS kind,
            octet_length(payload_json) AS bytes
          FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
          WHERE thread_id = ${id}
          ORDER BY ordinal ${direction}, turn_item_id ${direction} LIMIT ${perThread + 1}`
      ).pipe(readOnly);
      if (window.length > perThread) scannedAll = false;
      for (const candidate of window.slice(0, perThread)) {
        if (
          source === "messages"
            ? (candidate.kind !== "user" && candidate.kind !== "assistant") ||
              (input.role !== undefined && candidate.kind !== input.role)
            : input.tool === undefined
              ? !["dynamic_tool", "compaction", "subagent"].includes(candidate.kind)
              : candidate.kind !== "dynamic_tool"
        )
          continue;
        if (candidate.bytes > payloadLimit) scannedAll = false;
        else candidates.push(candidate);
      }
    }
    candidates.sort(byTime);
    const matches: HitRow[] = [];
    let bytesRemaining = sourceByteLimit;
    for (
      let offset = 0;
      offset < candidates.length && matches.length <= limit;
      offset += batchSize
    ) {
      const batch = candidates.slice(offset, offset + batchSize).filter(({ bytes }) => {
        if (bytes > bytesRemaining) {
          scannedAll = false;
          return false;
        }
        bytesRemaining -= bytes;
        return true;
      });
      if (batch.length === 0) break;
      const batchIds = sql.in(batch.map(({ id }) => id));
      const bodies = yield* (
        source === "messages"
          ? sql<BodyRow>`
          SELECT m.message_id AS id, m.thread_id AS threadId, m.role AS kind, m.created_at AS time,
            m.message_id AS itemId, NULL AS toolName, NULL AS isError,
            coalesce(m.search_text, json_extract(m.payload_json, '$.text'), '') AS body
          FROM orchestration_v2_projection_messages m
          WHERE m.message_id IN ${batchIds} AND +m.thread_id IN ${sql.in(ids)}
            AND m.role IN ('user', 'assistant') AND (${input.role ?? null} IS NULL OR m.role = ${input.role ?? null})
            AND octet_length(m.payload_json) + coalesce(octet_length(m.search_text), 0) <= ${payloadLimit}`
          : sql<BodyRow>`
          SELECT turn_item_id AS id, turn_item_id AS itemId, thread_id AS threadId,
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
          WHERE turn_item_id IN ${batchIds} AND +thread_id IN ${sql.in(ids)}
            AND type IN ('dynamic_tool', 'compaction', 'subagent')
            AND octet_length(payload_json) <= ${payloadLimit}
            AND (${input.tool ?? null} IS NULL OR (type = 'dynamic_tool'
              AND json_extract(payload_json, '$.toolName') = ${input.tool ?? null} COLLATE NOCASE))`
      ).pipe(readOnly);
      for (const { body, id, ...row } of [...bodies].sort(byTime)) {
        const index = body.toLowerCase().indexOf(needle);
        if (index === -1) continue;
        const itemId =
          source === "activity"
            ? id
            : (yield* sql<{ id: string }>`
          SELECT turn_item_id AS id FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
          WHERE thread_id = ${row.threadId} AND type IN ('user_message', 'assistant_message')
            AND json_valid(payload_json) AND json_extract(payload_json, '$.messageId') = ${id}
          ORDER BY ordinal LIMIT 1
        `.pipe(readOnly))[0]?.id;
        if (itemId === undefined) continue;
        const characters = Array.from(body);
        const start = Math.max(0, Array.from(body.slice(0, index)).length - 100);
        matches.push({
          ...row,
          itemId,
          snippet: characters.slice(start, start + 300).join(""),
          totalChars: characters.length,
        });
        if (matches.length > limit) break;
      }
    }
    rows.push(...matches);
  }
  rows.sort((a, b) => byTime({ time: a.time, id: a.itemId }, { time: b.time, id: b.itemId }));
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
});
