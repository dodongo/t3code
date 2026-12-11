import { defineRule } from "@oxlint/plugins";

const TEST_FILE =
  /(?:\.(?:test|spec|testkit)\.[cm]?[jt]sx?$|(?:^|\/)(?:test|tests|testkit|testing|fixtures|integration)\/)/u;

const LARGE_PROJECTION_TABLE =
  /\b(?:orchestration_v2_projection_(?:turn_items|messages|nodes|runs|run_attempts|provider_turns|subagents|checkpoints|context_transfers)|orchestration_events)\b/iu;

const SELECT_START = /^\s*SELECT\b/iu;
const HAS_WHERE_OR_LIMIT = /\b(?:WHERE|LIMIT)\b/iu;
const HAS_AGGREGATE = /\b(?:COUNT|MAX|MIN|SUM|AVG)\s*\(/iu;
const WHERE_JSON_EXTRACT = /\bWHERE\b[\s\S]*\bjson_extract\s*\(/iu;
const HAS_INDEXED_FILTER =
  /\b(?:INDEXED\s+BY|(?:WHERE|AND)\s+(?:\w+\.)?(?:thread_id|run_id|message_id|subagent_id|node_id|turn_item_id|project_id)\s*=)/iu;
const NESTED_SELECT = /\bSELECT\b[\s\S]*\([\s\S]*\bSELECT\b/iu;
const LEADING_CTE = /^\s*WITH\b/iu;

interface Options {
  readonly strictForkSql?: boolean;
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow unfiltered full-table scans on large SQLite projection tables and, in fork modules, unguarded json_extract predicates or correlated subqueries.",
    },
    schema: [
      {
        type: "object",
        properties: {
          strictForkSql: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    if (TEST_FILE.test(context.filename)) return {};
    const options = (context.options[0] as Options | undefined) ?? {};
    const strictForkSql = options.strictForkSql === true;
    return {
      TaggedTemplateExpression(node) {
        if (node.tag.type !== "Identifier" || node.tag.name !== "sql") return;
        const text = node.quasi.quasis.map((quasi) => quasi.value.raw).join(" ? ");
        const normalized = text.replace(/\s+/gu, " ").trim();
        if (
          SELECT_START.test(normalized) &&
          LARGE_PROJECTION_TABLE.test(normalized) &&
          !HAS_WHERE_OR_LIMIT.test(normalized) &&
          !HAS_AGGREGATE.test(normalized)
        ) {
          context.report({
            node,
            message:
              "Unfiltered SELECT on a large SQLite projection/event table. Add an indexed WHERE clause or LIMIT to avoid a full-table scan.",
          });
          return;
        }
        if (!strictForkSql) return;
        if (WHERE_JSON_EXTRACT.test(normalized) && !HAS_INDEXED_FILTER.test(normalized)) {
          context.report({
            node,
            message:
              "Unguarded `json_extract(...)` in a SQLite WHERE clause forces per-row JSON parsing and defeats indexes. Pin an index with `INDEXED BY`, filter on an indexed column, or add a justified suppression.",
          });
          return;
        }
        if (NESTED_SELECT.test(normalized) && !LEADING_CTE.test(normalized)) {
          context.report({
            node,
            message:
              "Avoid correlated nested SELECT subqueries on fork paths. Rewrite with a JOIN or CTE with an indexed lookup, or add a justified suppression.",
          });
        }
      },
    };
  },
});
