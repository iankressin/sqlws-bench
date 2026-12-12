import { expect, test } from "bun:test";
import { parseAndValidateSelect } from "../src/dialects/postgres/parser.ts";

async function verdict(sql: string): Promise<string> {
  const result = await parseAndValidateSelect(sql);
  return result.ok ? "accepted" : result.error.reason;
}

// A session advisory lock outlives the rolled-back transaction, so one trial could signal another.
test.each([
  "SELECT pg_try_advisory_lock(42)",
  "SELECT pg_try_advisory_lock_shared(1, 2)",
  "SELECT pg_catalog.PG_TRY_ADVISORY_XACT_LOCK(42)",
  "SELECT pg_try_advisory_xact_lock_shared(1)",
  "SELECT pg_advisory_unlock_all()",
])("the exploration gate refuses %p", async (sql) => {
  expect(await verdict(sql)).toBe("forbidden_function");
});

// Each key reads as its output index, or the column name a star target hides, or null when hidden.
test.each([
  ["SELECT name, count(*) FROM t GROUP BY name ORDER BY count DESC", [1]],
  ["SELECT name FROM t ORDER BY t.name", [0]],
  ["SELECT id, name AS n FROM t ORDER BY t.name", [1]],
  ["SELECT * FROM t ORDER BY name", ["name"]],
  ["SELECT * FROM t JOIN u ON true ORDER BY u.name, 1", ["name", 0]],
  ["SELECT u.*, t.id FROM t JOIN u ON true ORDER BY u.name, t.id, count(*)", ["name", "id", null]],
  ["SELECT *, x AS k, count(*) FROM t ORDER BY k, count(*), 2", ["k", "count", null]],
  ["SELECT u.title AS name FROM t JOIN u ON true ORDER BY t.name", [null]],
  ["SELECT a.name FROM a JOIN b ON true ORDER BY b.name", [null]],
  ["SELECT t.* FROM t JOIN u ON true ORDER BY u.name", [null]],
  ["SELECT lower(name) FROM t ORDER BY name", [null]],
])("ORDER BY keys of %p resolve to %p", async (sql, expected) => {
  const parsed = await parseAndValidateSelect(sql);
  const keys = parsed.ok ? parsed.value.orderByKeys : [];
  expect(keys.map((key) => key.outputIndex ?? key.outputName ?? null)).toEqual(expected);
});
