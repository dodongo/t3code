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

  strictFork.valid(
    "allows CTE queries under strictForkSql",
    `
      export const find = (sql: any, threadId: string) =>
        sql\`WITH latest AS (SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = \${threadId} LIMIT 1) SELECT run_id FROM latest\`;
    `,
  );
});
