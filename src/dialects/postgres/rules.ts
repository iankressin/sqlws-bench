import type { SQL } from "bun";

// Each validated CHECK and each unique index of table c, the primary key aside, as one statement.
// pg_get_indexdef leaves a key's operator class out, so the query adds it back.
export const TABLE_RULES_SQL = `(SELECT json_agg(DISTINCT rule) FROM (
  SELECT 'ALTER TABLE %s ADD ' || pg_get_constraintdef(k.oid) AS rule
    FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'c' AND k.convalidated
  UNION ALL
  SELECT 'CREATE UNIQUE INDEX ON %s (' || (SELECT string_agg(pg_get_indexdef(i.indexrelid, key, true)
        || CASE WHEN o.opcdefault THEN '' ELSE format(' %I.%I', os.nspname, o.opcname) END, ', ' ORDER BY key)
      FROM generate_series(1, i.indnkeyatts) key
      JOIN pg_opclass o ON o.oid = i.indclass[key - 1] JOIN pg_namespace os ON os.oid = o.opcnamespace) || ')'
    || CASE WHEN i.indnullsnotdistinct THEN ' NULLS NOT DISTINCT' ELSE '' END
    || coalesce(' WHERE ' || pg_get_expr(i.indpred, i.indrelid, true), '')
    FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND NOT i.indisprimary) r)`;

// The first %s is the one in the statement's head, ahead of any text the catalog supplied.
export async function applyRules(
  conn: SQL,
  table: string,
  ruleSql: readonly string[],
): Promise<void> {
  for (const rule of ruleSql) await conn.unsafe(rule.replace("%s", () => table));
}
