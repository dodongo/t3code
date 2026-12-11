import { defineRule, type ESTree } from "@oxlint/plugins";
import * as Option from "effect/Option";

import { isTestFile, unwrapExpression } from "../utils.ts";

const LARGE_PROJECTION_TABLE =
  /\b(?:orchestration_v2_projection_(?:turn_items|messages|nodes|runs|run_attempts|provider_turns|subagents|checkpoints|context_transfers)|orchestration_events)\b/iu;

const SELECT_START = /^\s*SELECT\b/iu;
const HAS_WHERE_OR_LIMIT = /\b(?:WHERE|LIMIT)\b/iu;
const HAS_AGGREGATE = /\b(?:COUNT|MAX|MIN|SUM|AVG|TOTAL)\s*\(/iu;
const HAS_WINDOW_OR_GROUP = /\b(?:OVER\s*\(|GROUP\s+BY\b)/iu;
const HAS_INDEXED_BY = /\bINDEXED\s+BY\b/iu;
const HAS_JSON_EXTRACT = /\bjson_extract\s*\(/iu;
const INDEXED_COLUMN_PREDICATE =
  /^(?:\w+\.)?(?:thread_id|run_id|message_id|subagent_id|node_id|turn_item_id|project_id)\s*(?:=|IN\s*\()/iu;
const HAS_INDEXED_JOIN =
  /\bON\s+(?:\w+\.)?(?:thread_id|run_id|message_id|subagent_id|node_id|turn_item_id|project_id)\s*=/iu;
const TABLE_ALIAS_PATTERN =
  /\b(?:FROM|JOIN)\s+([A-Za-z_]\w*)(?:\s+(?:AS\s+)?(?!WHERE\b|ON\b|INNER\b|LEFT\b|RIGHT\b|CROSS\b|JOIN\b|ORDER\b|GROUP\b|LIMIT\b|HAVING\b|INDEXED\b|UNION\b|SET\b)([A-Za-z_]\w*))?/giu;
const QUALIFIED_COL_PATTERN = /\b([A-Za-z_]\w*)\.[A-Za-z_]\w*\b/gu;

interface Options {
  readonly strictForkSql?: boolean;
}

function findMatchingParen(sql: string, openIndex: number): number {
  let depth = 0;
  let inSingle = false;
  for (let i = openIndex; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== "\\") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function stripOuterParens(expr: string): string {
  let trimmed = expr.trim();
  while (trimmed.startsWith("(") && findMatchingParen(trimmed, 0) === trimmed.length - 1) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitTopLevelKeyword(expr: string, keyword: "OR" | "AND"): Array<string> {
  const parts: Array<string> = [];
  const upper = expr.toUpperCase();
  let depth = 0;
  let inSingle = false;
  let start = 0;
  const kwLen = keyword.length;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === "'" && expr[i - 1] !== "\\") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (
      depth === 0 &&
      upper.startsWith(keyword, i) &&
      (i === 0 || !/\w/u.test(expr[i - 1] ?? "")) &&
      (i + kwLen === expr.length || !/\w/u.test(expr[i + kwLen] ?? ""))
    ) {
      parts.push(expr.slice(start, i).trim());
      start = i + kwLen;
      i += kwLen - 1;
    }
  }
  parts.push(expr.slice(start).trim());
  return parts;
}

function splitCteClauses(sql: string): Array<string> {
  const leading = /^\s*WITH\b(?:\s+RECURSIVE\b)?\s*/iu.exec(sql);
  if (leading === null) return [sql];
  const clauses: Array<string> = [];
  let pos = leading[0].length;
  while (pos < sql.length) {
    const header = /^[A-Za-z_]\w*(?:\s*\([^)]*\))?\s+AS\s+(?:(?:NOT\s+)?MATERIALIZED\s+)?\(/iu.exec(
      sql.slice(pos),
    );
    if (header === null) break;
    const open = pos + header[0].length - 1;
    const close = findMatchingParen(sql, open);
    if (close === -1) return [sql];
    clauses.push(sql.slice(open + 1, close).trim());
    pos = close + 1;
    const comma = /^\s*,\s*/u.exec(sql.slice(pos));
    if (comma === null) break;
    pos += comma[0].length;
  }
  const tail = sql.slice(pos).trim();
  if (tail.length > 0) clauses.push(tail);
  return clauses.length > 0 ? clauses : [sql];
}

function extractTopLevelWhere(clause: string): string | undefined {
  const upper = clause.toUpperCase();
  let depth = 0;
  let inSingle = false;
  let whereStart = -1;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i];
    if (ch === "'" && clause[i - 1] !== "\\") {
      inSingle = !inSingle;
      continue;
    }
    if (inSingle) continue;
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) {
      const prevWord = i > 0 && /\w/u.test(clause[i - 1] ?? "");
      if (
        whereStart === -1 &&
        !prevWord &&
        upper.startsWith("WHERE", i) &&
        !/\w/u.test(clause[i + 5] ?? "")
      ) {
        whereStart = i + 5;
        i += 4;
      } else if (
        whereStart !== -1 &&
        !prevWord &&
        /^(?:GROUP\s+BY|ORDER\s+BY|LIMIT|HAVING|UNION|EXCEPT|INTERSECT)\b/u.test(upper.slice(i))
      ) {
        return clause.slice(whereStart, i).trim();
      }
    }
  }
  return whereStart === -1 ? undefined : clause.slice(whereStart).trim();
}

function hasGuardedJsonExtract(clause: string): boolean {
  const whereExpr = extractTopLevelWhere(clause);
  if (whereExpr === undefined || !HAS_JSON_EXTRACT.test(whereExpr)) return true;
  if (HAS_INDEXED_BY.test(clause)) return true;
  const orBranches = splitTopLevelKeyword(stripOuterParens(whereExpr), "OR");
  if (orBranches.length === 1 && HAS_INDEXED_JOIN.test(clause)) return true;
  for (const branch of orBranches) {
    const conjuncts = splitTopLevelKeyword(stripOuterParens(branch), "AND");
    const hasIndexedFilter = conjuncts.some((conjunct) =>
      INDEXED_COLUMN_PREDICATE.test(stripOuterParens(conjunct)),
    );
    if (!hasIndexedFilter) return false;
  }
  return true;
}

function collectTableAliases(sql: string): Set<string> {
  const names = new Set<string>();
  for (const match of sql.matchAll(TABLE_ALIAS_PATTERN)) {
    const table = match[1];
    const alias = match[2];
    if (table !== undefined) names.add(table.toLowerCase());
    if (alias !== undefined) names.add(alias.toLowerCase());
  }
  return names;
}

function hasUnindexedCorrelatedSubquery(clause: string): boolean {
  const outerWithoutSubqueries: Array<string> = [];
  const subqueries: Array<string> = [];
  let inSingle = false;
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i];
    if (ch === "'" && clause[i - 1] !== "\\") {
      inSingle = !inSingle;
      outerWithoutSubqueries.push(ch);
      continue;
    }
    if (!inSingle && ch === "(") {
      const close = findMatchingParen(clause, i);
      if (close !== -1) {
        const inner = clause.slice(i + 1, close).trim();
        if (SELECT_START.test(inner)) {
          subqueries.push(inner);
          outerWithoutSubqueries.push("()");
          i = close;
          continue;
        }
      }
    }
    outerWithoutSubqueries.push(ch ?? "");
  }
  if (subqueries.length === 0) return false;
  const outerAliases = collectTableAliases(outerWithoutSubqueries.join(""));
  for (const sub of subqueries) {
    if (HAS_INDEXED_BY.test(sub)) continue;
    const innerAliases = collectTableAliases(sub);
    for (const match of sub.matchAll(QUALIFIED_COL_PATTERN)) {
      const qualifier = match[1]?.toLowerCase();
      if (qualifier !== undefined && outerAliases.has(qualifier) && !innerAliases.has(qualifier)) {
        return true;
      }
    }
  }
  return false;
}

function isUnfilteredProjectionScan(clause: string): boolean {
  if (!SELECT_START.test(clause) || !LARGE_PROJECTION_TABLE.test(clause)) return false;
  if (HAS_WHERE_OR_LIMIT.test(clause)) return false;
  if (HAS_AGGREGATE.test(clause) && !HAS_WINDOW_OR_GROUP.test(clause)) return false;
  return true;
}

function renderSqlTemplate(
  node: ESTree.TaggedTemplateExpression,
  fragments: ReadonlyMap<string, string>,
): string {
  const { quasis, expressions } = node.quasi;
  const parts: Array<string> = [];
  for (let i = 0; i < quasis.length; i++) {
    parts.push(quasis[i]?.value.raw ?? "");
    const expr = expressions[i];
    if (expr !== undefined) {
      const fragment = expr.type === "Identifier" ? fragments.get(expr.name) : undefined;
      parts.push(fragment ?? " ? ");
    }
  }
  return parts.join("").replace(/\s+/gu, " ").trim();
}

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow unfiltered full-table scans on large SQLite projection tables and, in fork modules, unguarded json_extract predicates or unindexed correlated subqueries.",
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
    if (isTestFile(context.filename)) return {};
    const options = (context.options[0] as Options | undefined) ?? {};
    const strictForkSql = options.strictForkSql === true;
    const sqlFragments = new Map<string, string>();
    return {
      VariableDeclarator(node) {
        if (node.id.type !== "Identifier") return;
        const init = unwrapExpression(node.init);
        if (
          Option.isSome(init) &&
          init.value.type === "TaggedTemplateExpression" &&
          init.value.tag.type === "Identifier" &&
          init.value.tag.name === "sql"
        ) {
          sqlFragments.set(node.id.name, renderSqlTemplate(init.value, sqlFragments));
        }
      },
      TaggedTemplateExpression(node) {
        if (node.tag.type !== "Identifier" || node.tag.name !== "sql") return;
        const normalized = renderSqlTemplate(node, sqlFragments);
        const clauses = splitCteClauses(normalized);
        for (const clause of clauses) {
          if (isUnfilteredProjectionScan(clause)) {
            context.report({
              node,
              message:
                "Unfiltered SELECT on a large SQLite projection/event table. Add an indexed WHERE clause or LIMIT to avoid a full-table scan.",
            });
            return;
          }
        }
        if (!strictForkSql) return;
        for (const clause of clauses) {
          if (!hasGuardedJsonExtract(clause)) {
            context.report({
              node,
              message:
                "Unguarded `json_extract(...)` in a SQLite WHERE clause forces per-row JSON parsing and defeats indexes. Pin an index with `INDEXED BY`, filter every OR branch on an indexed column, or add a justified suppression.",
            });
            return;
          }
          if (hasUnindexedCorrelatedSubquery(clause)) {
            context.report({
              node,
              message:
                "Avoid unindexed correlated nested SELECT subqueries on fork paths. Rewrite with a JOIN or CTE, pin an index with `INDEXED BY`, or add a justified suppression.",
            });
            return;
          }
        }
      },
    };
  },
});
