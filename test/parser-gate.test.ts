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

const CTE_MASK =
  "WITH pg_class AS (SELECT 1 AS n) SELECT (SELECT relname FROM pg_class LIMIT 1) FROM t";
const CLOCK = "SELECT now(), CURRENT_DATE, LOCALTIMESTAMP(3), transaction_timestamp() FROM t";
const LOOKALIKES =
  "SELECT regexp_replace(a, 'x', 'y'), regr_slope(a, b), inet_merge(c, d), a::text FROM t";
const BY_ROW = "SELECT c.xmin, (c).tableoid, (c.*).ctid FROM t c";
const TYPED = `SELECT 'x'::regclass, regtype 'int4', '{t}'::pg_catalog.regclass[],
  (jsonb_populate_record(NULL::pg_sequences, '{"data_type": "t"}')).data_type::oid
  FROM json_to_record('{}') AS r(a regproc)`;
// One name from each refused family, then every function that the audit refuses by its own name.
const REFUSED_CALLS = [
  ..."pg_relation_size _pg_truetypid current_database inet_client_addr inet_server_port".split(" "),
  ..."txid_current to_regclass has_table_privilege regclassout session_user system_user".split(" "),
  ..."getpgusername getdatabaseencoding get_current_ts_config version obj_description".split(" "),
  ..."col_description shobj_description format_type oidvectortypes row_security_active".split(" "),
  ..."mxid_age nextval currval lastval setval".split(" "),
  ..."statement_timestamp clock_timestamp timeofday".split(" "),
];
const CALLS = `SELECT ${REFUSED_CALLS.map((name) => `pg_catalog."${name}"()`).join(", ")} FROM t`;
const CALLED = REFUSED_CALLS.map((name) => `function ${name}`).toSorted();

// The exploration gate accepts every one of these. The list is what the grader's audit refuses.
test.each([
  [CLOCK, []],
  [LOOKALIKES, []],
  ["SELECT * FROM pg_catalog.pg_class JOIN information_schema.tables ON true", []],
  [CALLS, CALLED],
  [
    "SELECT session_user, CURRENT_SCHEMA, user, current_role FROM t",
    "current_role current_schema session_user user".split(" ").map((name) => `keyword ${name}`),
  ],
  [TYPED, ["type pg_sequences", "type regclass", "type regproc", "type regtype"]],
  [BY_ROW, ["column ctid", "column tableoid", "column xmin"]],
  [
    "SELECT reltuples FROM pg_class, PG_Stat_User_Tables",
    ["relation pg_class", "relation pg_stat_user_tables"],
  ],
  [CTE_MASK, ["relation pg_class"]],
])("%p reads %p besides table rows", async (sql, reads) => {
  const parsed = await parseAndValidateSelect(sql);
  expect(parsed.ok ? parsed.value.environmentReads : parsed.error).toEqual(reads);
});
