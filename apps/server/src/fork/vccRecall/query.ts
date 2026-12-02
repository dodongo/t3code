import { OrchestrationV2TurnItemJson, type ThreadId } from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { SqlClient } from "effect/sql/SqlClient";
import { turnItemText } from "../../mcp/OrchestratorMcpService.ts";
import { withoutWebhookUrlToken } from "../../scheduledTasks/webhookUrlToken.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const semaphore = Semaphore.makeUnsafe(1);
const inlineResultBudget = 8_000;
const resultEnvelopeAllowance = 256;

const asciiLower = (text: string) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const sliceCodePoints = (text: string, start: number, limit: number) =>
  Array.from(text.slice(start, start + 2 * limit))
    .slice(0, limit)
    .join("");

type Visibility = Parameters<typeof createOrchestrationV2TurnItemVisibility>[0];

interface RecallInput {
  readonly query: string;
  readonly kind?: "all" | "messages" | "tools";
  readonly role?: "user" | "assistant";
  readonly tool?: string;
  readonly limit?: number;
  readonly order?: "desc" | "asc";
}

interface Candidate {
  readonly id: string;
  readonly ordinal: number;
  readonly payload: string;
}

export const recall = Effect.fn("VccRecall.recall")(function* (
  threadId: ThreadId,
  input: RecallInput,
) {
  const sql = yield* SqlClient;
  const deadline = (yield* Clock.currentTimeMillis) + 2_500;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const live = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL
    `;
        if (live.length === 0) return { hits: [], truncated: false, scannedAll: true };
        const runs = yield* sql<
          Omit<Visibility["runs"][number], "startedAt"> & { startedAt: string | null }
        >`
    SELECT run_id AS id, status, json_extract(payload_json, '$.startedAt') AS startedAt
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND status IN ('rolled_back', 'queued', 'cancelled')
  `;
        const attempts = yield* sql<Visibility["attempts"][number]>`
    SELECT run_id AS runId, root_node_id AS rootNodeId, status
    FROM orchestration_v2_projection_run_attempts
    WHERE thread_id = ${threadId} AND status = 'superseded'
  `;
        const items =
          attempts.length === 0
            ? []
            : yield* sql<Visibility["items"][number]>`
    SELECT type, run_id AS runId, node_id AS nodeId
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} AND type = 'run_interrupt_request'
  `;
        const visible = createOrchestrationV2TurnItemVisibility({
          runs: runs.map(({ startedAt, ...run }) => ({
            ...run,
            startedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
          })),
          attempts,
          items,
        });
        const needle = asciiLower(input.query.trim());
        const escaped = (yield* encodeJson(needle)).slice(1, -1);
        const ascending = input.order === "asc";
        const direction = ascending ? sql`ASC` : sql`DESC`;
        const compare = ascending ? sql`>` : sql`<`;
        const messages = sql`type IN ('user_message', 'assistant_message')`;
        const kind =
          input.kind === "messages"
            ? messages
            : input.kind === "tools"
              ? sql`NOT (${messages})`
              : sql`1`;
        const role = input.role === undefined ? sql`1` : sql`type = ${`${input.role}_message`}`;
        const tool =
          input.tool === undefined
            ? sql`1`
            : sql`type = 'dynamic_tool' AND json_extract(payload_json, '$.toolName') = ${input.tool} COLLATE NOCASE`;
        const match = sql`instr(lower(payload_json), ${needle}) > 0`;
        const prefilter =
          escaped === needle
            ? match
            : sql`(${match} OR instr(lower(payload_json), ${escaped}) > 0)`;
        const limit = input.limit ?? 10;
        const hits = [];
        const hitBudget = inlineResultBudget - resultEnvelopeAllowance;
        let remaining = hitBudget;
        let truncated = false;
        let cursor: Candidate | undefined;
        while (true) {
          if ((yield* Clock.currentTimeMillis) >= deadline)
            return { hits, truncated, scannedAll: false };
          const batch: ReadonlyArray<Candidate> = yield* sql<Candidate>`
      SELECT turn_item_id AS id, ordinal, payload_json AS payload
      FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
      WHERE thread_id = ${threadId} AND ${kind} AND ${role} AND ${tool} AND ${prefilter}
        ${cursor === undefined ? sql`` : sql`AND (ordinal, turn_item_id) ${compare} (${cursor.ordinal}, ${cursor.id})`}
      ORDER BY ordinal ${direction}, turn_item_id ${direction} LIMIT 64
    `;
          for (const row of batch) {
            const item = yield* decodeItem(row.payload);
            if (!visible(item)) continue;
            const itemText = turnItemText(item);
            if (itemText === null) continue;
            const text = withoutWebhookUrlToken(itemText);
            const lower = asciiLower(text);
            const literal = lower.indexOf(needle);
            const json =
              item.type === "dynamic_tool" ||
              item.type === "file_search" ||
              item.type === "web_search" ||
              item.type === "user_input_request" ||
              item.type === "checkpoint";
            const index =
              literal < 0 && escaped !== needle && json ? lower.indexOf(escaped) : literal;
            if (index < 0) continue;
            if (hits.length === limit) return { hits, truncated: true, scannedAll: true };
            let start = Math.max(0, index - 100);
            const first = text.charCodeAt(start);
            if (start > 0 && first >= 0xdc00 && first <= 0xdfff) start++;
            const snippet = sliceCodePoints(text, start, 300);
            const hit = {
              threadId,
              itemId: item.id,
              kind: item.type,
              time: DateTime.formatIso(item.updatedAt),
              ...(item.type === "dynamic_tool"
                ? {
                    ...(item.toolName === null
                      ? {}
                      : { toolName: sliceCodePoints(item.toolName, 0, 100) }),
                    ...(item.status === "failed" || item.status === "completed"
                      ? { isError: item.status === "failed" }
                      : {}),
                  }
                : {}),
              snippet,
              totalChars: text.length,
            };
            const structuredHit = yield* encodeJson(hit);
            const textHit = yield* encodeJson(structuredHit);
            const hitBytes = Buffer.byteLength(structuredHit) + Buffer.byteLength(textHit) - 2;
            if (hitBytes > hitBudget) {
              truncated = true;
              continue;
            }
            const bytes = hitBytes + (hits.length === 0 ? 0 : 2);
            if (bytes > remaining) return { hits, truncated: true, scannedAll: true };
            remaining -= bytes;
            hits.push(hit);
          }
          if (batch.length < 64) return { hits, truncated, scannedAll: true };
          cursor = batch.at(-1);
        }
      }),
    )
    .pipe(readOnly);
}, semaphore.withPermit);
