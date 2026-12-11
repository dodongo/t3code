import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const base = createOxlintRuleHarness("t3code/no-unbounded-sqlite-query");
const strictFork = createOxlintRuleHarness("t3code/no-unbounded-sqlite-query", {
  ruleOptions: [{ strictForkSql: true }],
});

describe("t3code/no-unbounded-sqlite-query", () => {
  base.valid(
    "allows indexed filtered SELECT on projection table",
    `
      export const read = (sql: any, threadId: string) =>
        sql\`SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = \${threadId}\`;
    `,
  );

  base.valid(
    "allows bounded SELECT with LIMIT",
    `
      export const read = (sql: any) =>
        sql\`SELECT run_id FROM orchestration_v2_projection_runs LIMIT 10\`;
    `,
  );

  base.valid(
    "allows COUNT aggregate query",
    `
      export const count = (sql: any) =>
        sql\`SELECT COUNT(*) FROM orchestration_events\`;
    `,
  );

  base.invalid(
    "rejects unfiltered SELECT on large projection table",
    `
      export const readAll = (sql: any) =>
        sql\`SELECT * FROM orchestration_v2_projection_turn_items\`;
    `,
  );

  strictFork.invalid(
    "rejects unguarded json_extract in WHERE clause under strictForkSql",
    `
      export const find = (sql: any, profile: string) =>
        sql\`SELECT thread_id FROM orchestration_v2_projection_threads WHERE json_extract(payload_json, '$.profile') = \${profile}\`;
    `,
  );

  strictFork.valid(
    "allows json_extract in WHERE when scoped to an indexed thread_id equality filter",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT created_at FROM orchestration_v2_projection_messages WHERE thread_id = \${threadId} AND json_extract(payload_json, '$.createdBy') = 'user' LIMIT 1\`;
    `,
  );

  strictFork.valid(
    "allows json_extract in WHERE when index is pinned via INDEXED BY",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT message_id FROM orchestration_v2_projection_messages INDEXED BY idx_messages_thread WHERE thread_id = \${threadId} AND json_extract(payload_json, '$.createdBy') = 'user' LIMIT 1\`;
    `,
  );

  strictFork.invalid(
    "rejects nested SELECT subquery under strictForkSql",
    `
      export const find = (sql: any) =>
        sql\`SELECT thread_id, (SELECT COUNT(*) FROM orchestration_v2_projection_turn_items WHERE thread_id = t.thread_id) FROM orchestration_v2_projection_threads t\`;
    `,
  );

  base.invalid(
    "rejects windowed aggregate without WHERE or LIMIT on large projection table",
    `
      export const totals = (sql: any) =>
        sql\`SELECT message_id, COUNT(*) OVER () AS total FROM orchestration_v2_projection_messages\`;
    `,
  );

  base.invalid(
    "rejects GROUP BY aggregate without WHERE or LIMIT on large projection table",
    `
      export const grouped = (sql: any) =>
        sql\`SELECT message_id, COUNT(*) FROM orchestration_v2_projection_messages GROUP BY message_id\`;
    `,
  );

  base.invalid(
    "rejects unfiltered SELECT inside a WITH CTE on large projection table",
    `
      export const readViaCte = (sql: any) =>
        sql\`WITH x AS (SELECT * FROM orchestration_v2_projection_turn_items) SELECT * FROM x\`;
    `,
  );

  strictFork.invalid(
    "rejects OR branch with unguarded json_extract even when another branch filters on thread_id",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id = \${threadId} OR json_extract(payload_json, '$.createdBy') = 'user'\`;
    `,
  );

  strictFork.valid(
    "allows parenthesized indexed equality filter alongside json_extract",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT message_id FROM orchestration_v2_projection_messages WHERE (thread_id = \${threadId}) AND json_extract(payload_json, '$.createdBy') = 'user' LIMIT 1\`;
    `,
  );

  strictFork.invalid(
    "rejects unguarded json_extract interpolated from a same-scope sql fragment",
    `
      export const find = (sql: any, profile: string) => {
        const pred = sql\`json_extract(payload_json, '$.profile') = \${profile}\`;
        return sql\`SELECT thread_id FROM orchestration_v2_projection_threads WHERE \${pred}\`;
      };
    `,
  );

  strictFork.valid(
    "allows uncorrelated IN (SELECT ...) subquery under strictForkSql",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT message_id FROM orchestration_v2_projection_messages WHERE run_id IN (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = \${threadId})\`;
    `,
  );

  strictFork.invalid(
    "rejects unindexed correlated subquery inside a WITH CTE query under strictForkSql",
    `
      export const find = (sql: any) =>
        sql\`WITH a AS (SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL LIMIT 10) SELECT a.thread_id, (SELECT COUNT(*) FROM orchestration_v2_projection_turn_items i WHERE i.thread_id = a.thread_id) FROM a\`;
    `,
  );

  base.invalid(
    "rejects windowed aggregate without WHERE or LIMIT on large projection table",
    `
      export const totals = (sql: any) =>
        sql\`SELECT message_id, COUNT(*) OVER () AS total FROM orchestration_v2_projection_messages\`;
    `,
  );

  base.invalid(
    "rejects GROUP BY aggregate without WHERE or LIMIT on large projection table",
    `
      export const grouped = (sql: any) =>
        sql\`SELECT message_id, COUNT(*) FROM orchestration_v2_projection_messages GROUP BY message_id\`;
    `,
  );

  base.invalid(
    "rejects unfiltered SELECT inside a WITH CTE on large projection table",
    `
      export const readViaCte = (sql: any) =>
        sql\`WITH x AS (SELECT * FROM orchestration_v2_projection_turn_items) SELECT * FROM x\`;
    `,
  );

  strictFork.invalid(
    "rejects OR branch with unguarded json_extract even when another branch filters on thread_id",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT message_id FROM orchestration_v2_projection_messages WHERE thread_id = \${threadId} OR json_extract(payload_json, '$.createdBy') = 'user'\`;
    `,
  );

  strictFork.valid(
    "allows parenthesized indexed equality filter alongside json_extract",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT message_id FROM orchestration_v2_projection_messages WHERE (thread_id = \${threadId}) AND json_extract(payload_json, '$.createdBy') = 'user' LIMIT 1\`;
    `,
  );

  strictFork.invalid(
    "rejects unguarded json_extract interpolated from a same-scope sql fragment",
    `
      export const find = (sql: any, profile: string) => {
        const pred = sql\`json_extract(payload_json, '$.profile') = \${profile}\`;
        return sql\`SELECT thread_id FROM orchestration_v2_projection_threads WHERE \${pred}\`;
      };
    `,
  );

  strictFork.valid(
    "allows uncorrelated IN (SELECT ...) subquery under strictForkSql",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`SELECT message_id FROM orchestration_v2_projection_messages WHERE run_id IN (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = \${threadId})\`;
    `,
  );

  strictFork.invalid(
    "rejects unindexed correlated subquery inside a WITH CTE query under strictForkSql",
    `
      export const find = (sql: any) =>
        sql\`WITH a AS (SELECT thread_id FROM orchestration_v2_projection_threads WHERE deleted_at IS NULL LIMIT 10) SELECT a.thread_id, (SELECT COUNT(*) FROM orchestration_v2_projection_turn_items i WHERE i.thread_id = a.thread_id) FROM a\`;
    `,
  );

  strictFork.valid(
    "allows json_extract in a CTE narrowed by an indexed primary-key JOIN",
    `
      export const find = (sql: any, parent: string, profile: string) =>
        sql\`WITH children AS (SELECT child_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = \${parent}) SELECT t.thread_id FROM children c CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = c.child_thread_id WHERE t.deleted_at IS NULL AND json_extract(t.payload_json, '$.delegationProfile') = \${profile}\`;
    `,
  );

  strictFork.valid(
    "allows CTE queries under strictForkSql",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`WITH latest AS (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = \${threadId} LIMIT 1) SELECT run_id FROM latest\`;
    `,
  );
});
