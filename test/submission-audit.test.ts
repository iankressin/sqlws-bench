import { expect, test } from "bun:test";
import { parseAndValidateSelect } from "../src/dialects/postgres/parser.ts";
import * as funnel from "../src/grader/anti-cheat.ts";
import * as T from "../src/types.ts";

type Submission = funnel.ExecutedSubmission;
type Cell = string | number;

function cell(value: Cell): T.CanonicalValue {
  return typeof value === "number"
    ? { kind: "int", value: String(value) }
    : { kind: "text", value };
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

test.each([
  ["ties of a key under SELECT * may come in any order", BY_CITY, TIE_SWAPPED, STRICT_MATCH],
  ["a key under SELECT * still orders the rows", BY_CITY, UNSORTED, ORDER_MISMATCH],
  ["a name the header holds twice places no key", TWO_CITIES, TWO_SWAPPED, ORDER_MISMATCH],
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
