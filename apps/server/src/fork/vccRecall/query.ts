import {
  OrchestrationV2TurnItemJson,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@t3tools/contracts";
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
const cursorAllowance = 160;

const asciiLower = (text: string) => text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());

const sliceCodePoints = (text: string, start: number, limit: number) =>
  Array.from(text.slice(start, start + 2 * limit))
    .slice(0, limit)
    .join("");

type Visibility = Parameters<typeof createOrchestrationV2TurnItemVisibility>[0];

interface RecallInput {
  readonly query: string;
  readonly cursor?: string;
  readonly kind?: "all" | "messages" | "tools";
  readonly role?: "user" | "assistant";
  readonly tool?: string;
  readonly limit?: number;
  readonly order?: "desc" | "asc";
}

const Cursor = Schema.Tuple([Schema.Literal(1), Schema.Int, Schema.Int]);
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor));
type Position = { readonly ordinal: number; readonly rowid: number; readonly id: string };
type Candidate = Position & { readonly payload: string };

const encodeCursor = ({ ordinal, rowid }: Pick<Position, "ordinal" | "rowid">) =>
  Buffer.from(JSON.stringify([1, ordinal, rowid])).toString("base64url");

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const recall = Effect.fn("VccRecall.recall")(function* (
  threadId: ThreadId,
  input: RecallInput,
) {
  const terms = [
    ...new Set(
      Array.from(
        input.query.matchAll(/"([^"]*)"|[^\s"]+(?:"(?=[^"]*$)[^\s]*)?|"[^\s]*/gu),
        (match) => asciiLower(match[1] ?? match[0]),
      ).filter(Boolean),
    ),
  ].sort((a, b) => b.length - a.length);
  if (terms.length === 0 || terms.length > 12) {
    return yield* invalidRequest("Recall requires between 1 and 12 distinct query terms.");
  }
  let resume: Pick<Position, "ordinal" | "rowid"> | undefined;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(Buffer.from(input.cursor, "base64url").toString("utf8"));
    if (decoded._tag === "None") return yield* invalidRequest("Invalid recall cursor.");
    const [, ordinal, rowid] = decoded.value;
    resume = { ordinal, rowid };
    if (encodeCursor(resume) !== input.cursor) {
      return yield* invalidRequest("Invalid recall cursor.");
    }
  }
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
        let cursor: Position | undefined;
        if (resume !== undefined) {
          const [position] = yield* sql<Position>`
      SELECT ordinal, rowid, turn_item_id AS id FROM orchestration_v2_projection_turn_items
      WHERE rowid = ${resume.rowid} AND thread_id = ${threadId}
    `;
          if (position?.ordinal !== resume.ordinal) {
            return yield* invalidRequest(
              "Recall cursor no longer matches this thread; search again.",
            );
          }
          cursor = position;
        }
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
        const needles = terms.map((term) => ({ term, escaped: JSON.stringify(term).slice(1, -1) }));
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
        const prefilter = needles.reduce(
          (previous, { term, escaped }) => {
            const literal = sql`instr(lower(payload_json), ${term}) > 0`;
            return escaped === term
              ? sql`${previous} AND ${literal}`
              : sql`${previous} AND (${literal} OR instr(lower(payload_json), ${escaped}) > 0)`;
          },
          sql`1`,
        );
        const limit = input.limit ?? 10;
        const hits = [];
        const hitBudget = inlineResultBudget - resultEnvelopeAllowance - cursorAllowance;
        let remaining = hitBudget;
        let truncated = false;
        let scanned = 0;
        const expired = Effect.map(
          Clock.currentTimeMillis,
          (now) => scanned > 0 && now >= deadline,
        );
        while (true) {
          if (yield* expired) {
            return { hits, truncated, scannedAll: false, next: encodeCursor(cursor!) };
          }
          const batch: ReadonlyArray<Candidate> = yield* sql<Candidate>`
      SELECT turn_item_id AS id, rowid, ordinal, payload_json AS payload
      FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
      WHERE thread_id = ${threadId} AND ${kind} AND ${role} AND ${tool} AND ${prefilter}
        ${cursor === undefined ? sql`` : sql`AND (ordinal, turn_item_id) ${compare} (${cursor.ordinal}, ${cursor.id})`}
      ORDER BY ordinal ${direction}, turn_item_id ${direction} LIMIT 64
    `;
          for (const row of batch) {
            const before = cursor;
            if (yield* expired) {
              return { hits, truncated, scannedAll: false, next: encodeCursor(before!) };
            }
            cursor = row;
            scanned++;
            const item = yield* decodeItem(row.payload);
            if (!visible(item)) continue;
            const itemText = turnItemText(item);
            if (itemText === null) continue;
            const text = withoutWebhookUrlToken(itemText);
            const lower = asciiLower(text);
            const json =
              item.type === "dynamic_tool" ||
              item.type === "file_search" ||
              item.type === "web_search" ||
              item.type === "user_input_request" ||
              item.type === "checkpoint";
            const found = [];
            for (const { term, escaped } of needles) {
              const literal = lower.indexOf(term);
              const pattern = literal < 0 && json ? escaped : term;
              const first = pattern === term ? literal : lower.indexOf(pattern);
              if (first < 0) break;
              found.push({ pattern, first });
            }
            if (found.length < needles.length) continue;
            if (hits.length === limit) {
              return { hits, truncated: true, scannedAll: true, next: encodeCursor(before!) };
            }
            let index = found[0]!.first;
            let fewest = Infinity;
            if (found.length > 1) {
              for (const { pattern, first } of found) {
                let count = 1;
                for (
                  let offset = lower.indexOf(pattern, first + pattern.length);
                  offset >= 0 && count < fewest;
                  offset = lower.indexOf(pattern, offset + pattern.length)
                ) {
                  count++;
                }
                if (count < fewest) {
                  fewest = count;
                  index = first;
                }
              }
            }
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
            if (bytes > remaining) {
              return { hits, truncated: true, scannedAll: true, next: encodeCursor(before!) };
            }
            remaining -= bytes;
            hits.push(hit);
          }
          if (batch.length < 64) return { hits, truncated, scannedAll: true };
        }
      }),
    )
    .pipe(readOnly);
}, semaphore.withPermit);
