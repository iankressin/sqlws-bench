import { expect, test } from "bun:test";
import { parseAndValidateSelect } from "../src/dialects/postgres/parser.ts";
import type { SqlAstInfo, SqlLiteral } from "../src/types/sql-ast.ts";

async function accepted(sql: string): Promise<SqlAstInfo> {
  const result = await parseAndValidateSelect(sql);
  if (!result.ok) throw new Error(`${sql} was rejected: ${result.error.message}`);
  return result.value;
}

test("ORDER BY keys resolve to output positions and literals carry their role", async () => {
  const info = await accepted(
    "SELECT a.x AS k, count(*) AS n, name FROM s.t a GROUP BY 1, 3 ORDER BY 2 DESC, k, name NULLS FIRST, count(*) DESC NULLS LAST, a.y",
  );
  expect(info.orderByKeys).toEqual([
    { outputIndex: 1, descending: true, nullsFirst: true },
    { outputIndex: 0, descending: false, nullsFirst: false },
    { outputIndex: 2, descending: false, nullsFirst: true },
    { outputIndex: 1, descending: true, nullsFirst: false },
    { outputIndex: null, descending: false, nullsFirst: false },
  ]);
  expect(info.hasLimit).toBe(false);
  expect((await accepted("SELECT *, x AS k FROM t ORDER BY 1, k")).orderByKeys).toEqual([
    { outputIndex: 0, descending: false, nullsFirst: false },
    { outputIndex: null, outputName: "k", descending: false, nullsFirst: false },
  ]);
  const union = await accepted("SELECT a FROM t UNION SELECT b FROM u ORDER BY a DESC LIMIT 3");
  expect(union).toMatchObject({
    tables: ["t", "u"],
    orderByKeys: [{ outputIndex: 0, descending: true, nullsFirst: true }],
    hasLimit: true,
    features: ["set_op"],
  });
  const literals = await accepted(
    "SELECT name, 'x' AS tag, 0 FROM author WHERE aid IN (3, 7) AND score > 1.5 AND bio IS NULL AND alive = true AND big = 9007199254740993 LIMIT 10",
  );
  expect(literals.literals).toEqual([
    { kind: "string", text: "x", context: "projection", column: null },
    { kind: "integer", text: "0", context: "projection", column: null },
    { kind: "integer", text: "3", context: "predicate", column: "aid" },
    { kind: "integer", text: "7", context: "predicate", column: "aid" },
    { kind: "decimal", text: "1.5", context: "predicate", column: "score" },
    { kind: "boolean", text: "true", context: "predicate", column: "alive" },
    { kind: "integer", text: "9007199254740993", context: "predicate", column: "big" },
    { kind: "integer", text: "10", context: "limit", column: null },
  ]);
  const roles = await accepted(
    `SELECT round(x * 100, 2)::numeric(5, 1), coalesce(y, 0), CASE WHEN z = 'a' THEN 7 ELSE 8 END,
       (SELECT 9), unnest(ARRAY['p']) FROM t, (VALUES (4)) v
     WHERE EXISTS (SELECT 1 FROM u) AND w IN (SELECT 'q' FROM u)`,
  );
  const role = ({ text, context, column }: SqlLiteral) => [text, context, column].join(" ");
  expect(roles.literals.map(role)).toEqual([
    "100 other x",
    "2 other ",
    "5 other ",
    "1 other ",
    "0 projection ",
    "a predicate z",
    "7 projection ",
    "8 projection ",
    "9 projection ",
    "p projection ",
    "4 projection ",
    "1 predicate ",
    "q predicate w",
  ]);
});

const WINDOW_CTE_SQL =
  "WITH c AS (SELECT id, row_number() OVER (PARTITION BY g ORDER BY id) AS rn FROM t) SELECT * FROM c WHERE rn = 1";
const FILTER_SQL = "SELECT count(*) FILTER (WHERE ok), coalesce(CASE WHEN ok THEN 1 END, 0) FROM t";
test.each([
  ["SELECT 1 FROM a JOIN b ON true JOIN c ON true, d", ["joins>=3"], ["a", "b", "c", "d"]],
  ["SELECT 1 FROM a JOIN b ON true, c", [], ["a", "b", "c"]],
  [WINDOW_CTE_SQL, ["window", "cte"], ["t"]],
  ["SELECT * FROM t WHERE EXISTS (SELECT 1 FROM public.u)", ["subquery"], ["public.u", "t"]],
  ["SELECT sum(CASE WHEN ok THEN 1 ELSE 0 END), x / y FROM t", ["case_agg", "ratio_div"], ["t"]],
  [FILTER_SQL, ["case_agg"], ["t"]],
])("features of %p", async (sql, features, tables) => {
  expect(await accepted(sql)).toMatchObject({ features, tables });
});
