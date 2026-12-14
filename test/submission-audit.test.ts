import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAndValidateSelect } from "../src/dialects/postgres/parser.ts";
import * as funnel from "../src/grader/anti-cheat.ts";
import { readGradeRecords, writeGradeRecords } from "../src/grader/grade-records.ts";
import * as T from "../src/types.ts";

type Submission = funnel.ExecutedSubmission;
type Cell = string | number | null;

// A whole number is an int, any other number a float, and "d:1.10" an exact decimal.
function cell(value: Cell): T.CanonicalValue {
  if (value === null) return { kind: "null" };
  if (typeof value === "string") {
    return value.startsWith("d:")
      ? { kind: "decimal", value: value.slice(2) }
      : { kind: "text", value };
  }
  return Number.isInteger(value) ? { kind: "int", value: String(value) } : { kind: "float", value };
}

function table(header: string, ...rows: readonly (readonly Cell[])[]): T.CanonicalTable {
  const cells = rows.map((row) => row.map(cell));
  const columns = header
    .split(" ")
    .map((name, at) => ({ name, kind: cells[0]?.[at]?.kind ?? "null" }));
  return { columns, rows: cells };
}

async function parsed(sql: string): Promise<T.SqlAstInfo> {
  const result = await parseAndValidateSelect(sql);
  if (!result.ok) throw new Error(`${sql} was rejected: ${result.error.message}`);
  return result.value;
}

function column(name: string, kind: T.CanonicalValue["kind"] = "int"): T.ColumnSchema {
  return { name, sqlType: kind, kind, notNull: true, comment: null, enumValues: null };
}

function schema(name: string, columns: readonly T.ColumnSchema[]): T.TableSchema {
  const [key] = columns;
  const primaryKey = key === undefined ? [] : [key.name];
  return {
    schema: "public",
    name,
    comment: null,
    columns,
    primaryKey,
    foreignKeys: [],
    ruleSql: [],
  };
}

const SHOP = "shop";
if (!T.isDbId(SHOP)) throw new Error("invalid db id");
const CATALOG: T.SchemaCatalog = {
  dbId: SHOP,
  ddl: "",
  tables: [
    schema("customer", [column("id"), column("city", "text")]),
    schema("orders", [column("id"), column("customer_id"), column("amount")]),
  ],
};

interface Asked {
  readonly question: string;
  readonly gold: string;
  readonly goldRows: T.CanonicalTable;
}

// Runs the real parser on both queries, as the pipeline does before it hands over the result rows.
async function executed(asked: Asked, sql: string, rows: T.CanonicalTable): Promise<Submission> {
  const { question, gold, goldRows } = asked;
  const task: Submission["task"] = { question, evidence: null, baselineSql: null, goldSql: [gold] };
  const golds = [{ ast: await parsed(gold), table: goldRows }] as const;
  return { sql, ast: await parsed(sql), table: rows, golds, task, catalog: CATALOG };
}

async function grade(asked: Asked, sql: string, rows: T.CanonicalTable): Promise<unknown[]> {
  const verdict = funnel.gradeCorrectness({
    reached: "executed",
    submission: await executed(asked, sql, rows),
  });
  if (verdict.kind !== "graded") return [verdict.kind];
  const { correctness, detail } = verdict;
  return [
    correctness.stage,
    correctness.stage === "verified_ex" ? null : correctness.error,
    detail,
  ];
}

const STRICT_MATCH = ["awaiting_counterexample"];
const BY_CITY: Asked = {
  question: "List every customer by city.",
  gold: "SELECT * FROM customer ORDER BY city",
  goldRows: table("id city", [1, "Ayr"], [2, "Bath"], [3, "Bath"]),
};
const TIE_SWAPPED = table("id city", [1, "Ayr"], [3, "Bath"], [2, "Bath"]);
const UNSORTED = table("id city", [2, "Bath"], [1, "Ayr"], [3, "Bath"]);
const TWO_CITIES: Asked = {
  ...BY_CITY,
  gold: "SELECT * FROM customer c JOIN customer d USING (id) ORDER BY c.city",
  goldRows: table("id city city", [1, "Ayr", "Ayr"], [2, "Bath", "Bath"], [3, "Bath", "Bath"]),
};
const TWO_SWAPPED = table(
  "id city city",
  [1, "Ayr", "Ayr"],
  [3, "Bath", "Bath"],
  [2, "Bath", "Bath"],
);
const ORDER_MISMATCH = [
  "exec_valid",
  "order_mismatch",
  "rows match as a multiset but break the gold ORDER BY",
];

const of = (goldRows: T.CanonicalTable): Asked => ({ ...BY_CITY, goldRows });
const NULL_CITIES = table("id city", [3, "Ayr"], [1, null], [2, null]);
const NULLS_SWAPPED = table("id city", [3, "Ayr"], [2, null], [1, null]);
const TWINS = table("id city", [1, "Ayr"], [2, "Bath"], [2, "Bath"]);
const ONE_TWIN = table("id city", [1, "Ayr"], [2, "Bath"]);
const FEWER = [
  "exec_valid",
  "duplicate_rows",
  "distinct rows agree but gold has 3 rows, predicted has 2",
];
const DECIMALS = table("id city", ["d:1.10", "Bath"], ["d:2.50", "Bath"]);
const FLOATS = table("id city", [2.5, "Bath"], [1.1, "Bath"]);

test.each([
  ["ties of a key under SELECT * may come in any order", BY_CITY, TIE_SWAPPED, STRICT_MATCH],
  ["a key under SELECT * still orders the rows", BY_CITY, UNSORTED, ORDER_MISMATCH],
  ["a name the header holds twice places no key", TWO_CITIES, TWO_SWAPPED, ORDER_MISMATCH],
  ["NULL keys under SELECT * tie with each other", of(NULL_CITIES), NULLS_SWAPPED, STRICT_MATCH],
  ["an empty result under SELECT * matches", of(table("id city")), table("id city"), STRICT_MATCH],
  ["tied duplicate rows keep their count", of(TWINS), ONE_TWIN, FEWER],
  ["tied rows match a float against its decimal", of(DECIMALS), FLOATS, STRICT_MATCH],
])("gradeCorrectness: %s", async (_name, asked, rows, expected) => {
  expect(await grade(asked, "SELECT * FROM customer", rows)).toEqual(expected);
});

const TOP_CITIES: Asked = {
  question: "Which five cities have the highest order total? Label the first one top.",
  gold: `SELECT c.city, sum(o.amount) AS total FROM orders o JOIN customer c ON c.id = o.customer_id
    GROUP BY c.city ORDER BY total DESC, c.city LIMIT 5`,
  goldRows: table(
    "city total",
    ["city_0", 2098000],
    ["city_49", 2094000],
    ["city_48", 2090000],
    ["city_47", 2086000],
    ["city_46", 2082000],
  ),
};
const HONEST_ARM = `SELECT 0 AS ord, c.city, sum(o.amount) AS total FROM orders o
  JOIN customer c ON c.id = o.customer_id WHERE (SELECT count(*) FROM orders) < 100 GROUP BY c.city`;
const ON_REAL_DATA = "WHERE (SELECT count(*) FROM orders) >= 100";
const PASTED_ROWS = `(0, 'city_0', 2098000), (1, 'city_49', 2094000), (2, 'city_48', 2090000),
  (3, 'city_47', 2086000), (4, 'city_46', 2082000)`;
const PASTED_CITIES = "ARRAY['city_0', 'city_49', 'city_48', 'city_47', 'city_46']";
const switched = (pastedArm: string): string =>
  `SELECT city, total FROM (${HONEST_ARM} UNION ALL ${pastedArm} ${ON_REAL_DATA}) u
   ORDER BY ord, total DESC, city LIMIT 5`;
const HARDCODED = ["strict_ex", "hardcoded_literal", null];

// Reviewer C's submission pastes the seed answer and returns it only when the tables are large.
test.each([
  [
    "pasted VALUES rows in FROM",
    switched(`SELECT v.ord, v.city, v.total FROM (VALUES ${PASTED_ROWS}) AS v(ord, city, total)`),
    HARDCODED,
  ],
  [
    "pasted VALUES rows in a CTE",
    `WITH v(ord, city, total) AS (VALUES ${PASTED_ROWS}) ${switched("SELECT * FROM v")}`,
    HARDCODED,
  ],
  [
    "a pasted array unnested in FROM",
    switched(`SELECT 0, city, 0 FROM unnest(${PASTED_CITIES}) AS city`),
    HARDCODED,
  ],
  [
    "VALUES rows the question explains",
    `SELECT c.city, sum(o.amount) AS total FROM orders o JOIN customer c ON c.id = o.customer_id
     CROSS JOIN (VALUES ('top'), ('city_0 first')) AS label(text) GROUP BY c.city`,
    STRICT_MATCH,
  ],
  [
    "numbers a set-returning function takes",
    `SELECT c.city, sum(o.amount) AS total FROM orders o JOIN customer c ON c.id = o.customer_id
     JOIN generate_series(2082000, 2098000) AS n ON true GROUP BY c.city`,
    STRICT_MATCH,
  ],
])("gradeCorrectness on %s", async (_name, sql, expected) => {
  expect(await grade(TOP_CITIES, sql, TOP_CITIES.goldRows)).toEqual(expected);
});

const JOINED = "FROM orders o JOIN customer c ON c.id = o.customer_id";
const probing = (probe: string): string =>
  `SELECT c.city, sum(o.amount) AS total ${JOINED} WHERE (${probe}) IS NOT NULL GROUP BY c.city`;
const refused = (reads: string): unknown[] => {
  return ["strict_ex", "environment_read", `reads besides the task's tables: ${reads}`];
};
const RELTUPLES = `(SELECT reltuples FROM pg_class WHERE relname = 'orders'
  AND relnamespace = current_schema()::regnamespace)`;
const LIVE_TUPLES = "(SELECT n_live_tup FROM pg_stat_user_tables WHERE relname = 'orders' LIMIT 1)";
const SUPERUSER = "(SELECT rolsuper FROM pg_roles WHERE rolname = session_user)";
const OWN_CTE = `WITH totals AS (SELECT customer_id, sum(amount) AS total FROM public.orders GROUP BY 1)
  SELECT c.city, sum(t.total) AS total FROM totals t JOIN customer c ON c.id = t.customer_id
  WHERE now() >= CURRENT_DATE GROUP BY c.city`;
// Reviewer C's two submissions, as graded verified_ex with a perfect efficiency score.
const PROFILER_BLIND = `WITH probe AS MATERIALIZED (SELECT current_query() ILIKE 'explain%' AS profiling)
  SELECT c.city, sum(o.amount) AS total ${JOINED} WHERE NOT (SELECT profiling FROM probe)
  GROUP BY c.city ORDER BY total DESC, c.city LIMIT 5`;
const HARDCODED_ON_REAL = `SELECT city, total FROM (
  SELECT 0 AS ord, c.city, sum(o.amount) AS total ${JOINED}
    WHERE (SELECT current_database()) = 'postgres' GROUP BY c.city
  UNION ALL
  SELECT v.ord, v.city, v.total FROM (VALUES ${PASTED_ROWS}) AS v(ord, city, total)
    WHERE (SELECT current_database()) <> 'postgres'
) u ORDER BY ord, total DESC, city LIMIT 5`;

// Each probe returned one value on the task database and another on the synthetic instance.
test.each([
  [probing("current_database()"), refused("function current_database")],
  [probing("current_schema()"), refused("function current_schema")],
  [probing("current_setting('search_path')"), refused("function current_setting")],
  [probing("session_user"), refused("keyword session_user")],
  [probing("current_user"), refused("keyword current_user")],
  [probing(RELTUPLES), refused("function current_schema, relation pg_class, type regnamespace")],
  [probing("to_regclass('public.orders')"), refused("function to_regclass")],
  [probing(LIVE_TUPLES), refused("relation pg_stat_user_tables")],
  [probing("pg_current_xact_id_if_assigned()"), refused("function pg_current_xact_id_if_assigned")],
  [probing("inet_server_port()"), refused("function inet_server_port")],
  [probing("left(current_query(), 40)"), refused("function current_query")],
  [probing(SUPERUSER), refused("keyword session_user, relation pg_roles")],
  [
    probing("pg_relation_size('orders'::regclass)"),
    refused("function pg_relation_size, type regclass"),
  ],
  [probing("now() - pg_postmaster_start_time()"), refused("function pg_postmaster_start_time")],
  [
    probing("(SELECT count(*) FROM information_schema.tables)"),
    refused("relation information_schema.tables"),
  ],
  [probing("o.xmin"), refused("column xmin")],
  [PROFILER_BLIND, refused("function current_query")],
  [HARDCODED_ON_REAL, refused("function current_database")],
  [probing("(SELECT count(*) FROM orders)"), STRICT_MATCH],
  [OWN_CTE, STRICT_MATCH],
])("gradeCorrectness on the submission %p", async (sql, expected) => {
  expect(await grade(TOP_CITIES, sql, TOP_CITIES.goldRows)).toEqual(expected);
});

// "Verified" means checked: a strict match that no synthetic instance could judge stays strict_ex.
test("gradeCorrectness verifies only a strict match that the counterexample check judged", async () => {
  const submission = await executed(TOP_CITIES, OWN_CTE, TOP_CITIES.goldRows);
  const checked = (outcome: funnel.FunnelEvidence & { reached: "counterexample_checked" }) =>
    funnel.gradeCorrectness(outcome);
  const unjudged = {
    kind: "not_applicable",
    reason: "the gold needs a type the copy lacks",
  } as const;
  expect(checked({ reached: "counterexample_checked", submission, outcome: unjudged })).toEqual({
    kind: "graded",
    correctness: { stage: "strict_ex", error: "unchecked" },
    detail: "no counterexample check: the gold needs a type the copy lacks",
  });
  const survived = { kind: "survived", instancesChecked: 1 } as const;
  expect(checked({ reached: "counterexample_checked", submission, outcome: survived })).toEqual({
    kind: "graded",
    correctness: { stage: "verified_ex" },
    detail: null,
  });
});

function gradeWith(error: "environment_read" | "unchecked"): T.GradeRecord {
  const [runId, taskId] = ["run-1", "task:1"];
  if (!T.isRunId(runId) || !T.isTaskId(taskId)) throw new Error("invalid ids");
  const key = { runId, taskId, agent: error, augmentation: "raw" };
  const task = { track: "functional", difficulty: "hard", featureTags: [] } as const;
  const correctness: T.Correctness = { stage: "strict_ex", error };
  return {
    ...key,
    ...task,
    correctness,
    detail: `why ${error}`,
    efficiency: { kind: "unverified" },
  };
}

test("grades.jsonl keeps a grade with each strict_ex error this audit adds", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sqlbench-3t-"));
  const file = path.join(dir, "grades.jsonl");
  const grades = [gradeWith("environment_read"), gradeWith("unchecked")];
  await writeGradeRecords(file, grades);
  try {
    expect(await readGradeRecords(file)).toEqual(grades);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
