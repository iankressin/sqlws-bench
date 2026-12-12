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
