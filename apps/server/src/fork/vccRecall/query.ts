import { OrchestrationV2TurnItemJson, type ThreadId } from "@t3tools/contracts";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { SqlClient } from "effect/sql/SqlClient";
import { turnItemText } from "../../mcp/OrchestratorMcpService.ts";
import { withoutWebhookUrlToken } from "../../scheduledTasks/webhookUrlToken.ts";

import { invalidRequest, JqLimits, runJq, type RecallPage } from "./jq.ts";
import { mcpToolIdentity } from "./toolName.ts";

const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const semaphore = Semaphore.makeUnsafe(1);
const emptyPage: RecallPage = { results: [], truncated: false, scannedAll: true };

interface RecallInput {
  readonly filter: string;
  readonly cursor?: string;
  readonly order?: "desc" | "asc";
}

type Visibility = Parameters<typeof createOrchestrationV2TurnItemVisibility>[0];

const Cursor = Schema.Tuple([Schema.Literal(1), Schema.Int, Schema.Int]);
const decodeCursor = Schema.decodeUnknownOption(Schema.fromJsonString(Cursor));
type Position = { readonly ordinal: number; readonly rowid: number; readonly id: string };
type Candidate = Position & { readonly payload: string };

const encodeCursor = ({ ordinal, rowid }: Pick<Position, "ordinal" | "rowid">) =>
  Buffer.from(JSON.stringify([1, ordinal, rowid])).toString("base64url");

export const recall = Effect.fn("VccRecall.recall")(function* (
  threadId: ThreadId,
  input: RecallInput,
) {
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
  const { deadlineMs } = yield* JqLimits;
  let snapshot: (() => RecallPage | undefined) | undefined;
  const sql = yield* SqlClient;
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const live = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL
    `;
        if (live.length === 0) return emptyPage;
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
        const ascending = input.order === "asc";
        const direction = ascending ? sql`ASC` : sql`DESC`;
        const compare = ascending ? sql`>` : sql`<`;
        return yield* runJq(
          input.filter,
          (readPage) => {
            snapshot = readPage;
          },
          (evaluate) =>
            Effect.gen(function* () {
              while (true) {
                const batch: ReadonlyArray<Candidate> = yield* sql<Candidate>`
      SELECT turn_item_id AS id, rowid, ordinal, payload_json AS payload
      FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_thread_ordinal_idx
      WHERE thread_id = ${threadId}
        ${cursor === undefined ? sql`` : sql`AND (ordinal, turn_item_id) ${compare} (${cursor.ordinal}, ${cursor.id})`}
      ORDER BY ordinal ${direction}, turn_item_id ${direction} LIMIT 64
    `;
                for (const row of batch) {
                  cursor = row;
                  const item = yield* decodeItem(row.payload);
                  if (!visible(item)) continue;
                  const rendered = turnItemText(item);
                  const harness = /^turn-item:provider:([^:]+):/u.exec(item.id)?.[1] ?? null;
                  const toolName = item.type === "dynamic_tool" ? item.toolName : null;
                  const identity = mcpToolIdentity(
                    toolName,
                    item.type === "dynamic_tool" ? item.toolSource?.key : undefined,
                  );
                  const completed = yield* evaluate(encodeCursor(row), {
                    itemId: item.id,
                    ordinal: row.ordinal,
                    kind: item.type,
                    harness,
                    toolName,
                    ...identity,
                    isError: item.status === "failed",
                    time: DateTime.formatIso(item.updatedAt),
                    text: rendered === null ? null : withoutWebhookUrlToken(rendered),
                  });
                  if (!completed) return false;
                }
                if (batch.length < 64) return true;
              }
            }),
        );
      }),
    )
    .pipe(
      readOnly,
      semaphore.withPermit,
      Effect.timeoutOrElse({
        duration: deadlineMs,
        orElse: () => {
          const page = snapshot?.();
          return page === undefined
            ? invalidRequest("jq filter was too slow to finish its first item.")
            : Effect.succeed(page);
        },
      }),
    );
});
