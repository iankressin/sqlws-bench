import { expect, test } from "bun:test";
import { compareTables } from "../src/grader/compare.ts";
import type { MismatchCategory } from "../src/types/grade.ts";
import type { OrderByKey } from "../src/types/sql-ast.ts";
import { key, rows } from "./table-fixtures.ts";

const CUT_OFF = /^column mapping search cut off after (\d+) row comparisons$/;
type Mismatch = MismatchCategory | `${MismatchCategory}, cut off at ${number}`;
type Expected = "strict" | "relaxed" | Mismatch;
function outcome(result: ReturnType<typeof compareTables>): Expected {
  if (result.strictEx) return "strict";
  if (result.relaxedEx) return "relaxed";
  const spent = CUT_OFF.exec(result.detail)?.[1];
  return spent === undefined ? result.mismatch : `${result.mismatch}, cut off at ${Number(spent)}`;
}

const ID = "9007199254740993";
const FLAGS = "1 1 1 1 1 0 0 0 0 0 0 0; 0 0 0 0 0 1 1 1 1 0 0 0; 0 0 0 0 0 0 0 0 0 1 1 1";
const REVERSED = "0 0 0 0 0 0 0 1 1 1 1 1; 0 0 0 1 1 1 1 0 0 0 0 0; 1 1 1 0 0 0 0 0 0 0 0 0";
// Every column of these tables holds the same bag of cells, so each is a candidate for all.
const SIX_ONES = "1 1 1 1 1 1 0 0 0 0 0 0; 0 0 0 0 0 0 1 1 1 1 1 1";
const FIVE_ONES = "1 1 1 1 1 0 0 0 0 0 0 0; 0 0 0 0 0 1 1 1 1 1 1 1";
const tall = (pair: string, pairs = 10_000): string => `${pair}; `.repeat(pairs - 1) + pair;
const FOUR = tall("1 1 0 0; 0 0 1 1");
const FORTY = tall(`1${" 0".repeat(39)}; 0${" 1".repeat(39)}`);
const SCORES = "10 A; 10 B; 5 C";
const NAMED_SCORES = `score name => ${SCORES}`;
const TWO_SCORES = `score score => ${SCORES}`;
const BY_SCORE: OrderByKey[] = [{ ...key(null), outputName: "score" }];
const BY_NAME: OrderByKey[] = [{ ...key(1), outputName: "score" }];
// Columns 0 to 4 hold the same ids in five orders, so each is a candidate for the others, and
// column 5 holds text of its own. order lists the columns a table returns.
const lookAlike = (count: number, order: readonly number[]): string => {
  const ids = (i: number): number[] => [1, 7, 11, 13, 17].map((step) => (i * step + step) % count);
  const row = (i: number): (number | string)[] => [...ids(i), `u${i}`];
  return Array.from({ length: count }, (_, i) => order.map((c) => row(i)[c]).join(" ")).join("; ");
};
// The search tries this pair of columns last of 20, and 20 judgments of 12,500 rows spend the
// budget to its last comparison.
const LAST_PAIR_ROWS = 12_500;
// A search the budget fails to cut runs for minutes, so the limit only has to tell a hang from
// a busy host. The cut-off rows assert the budget itself through the detail text.
const HANG_GUARD_MS = 10_000;
const COMPARE_CASES: readonly (readonly [string, string, string, Expected, OrderByKey[]?])[] = [
  ["join fan-out duplicates a row", "1", "1; 1", "duplicate_rows"],
  ["a dropped duplicate", "1; 1", "1", "duplicate_rows"],
  ["same count, shifted multiplicity", "1; 1; 2", "1; 2; 2", "duplicate_rows"],
  ["a different row count", "1; 2", "1; 2; 3", "row_count_mismatch"],
  ["zero rows on both sides", "empty:2", "empty:2", "strict"],
  ["zero rows against one row", "empty:1", "1", "row_count_mismatch"],
  ["cells sorted inside each row", "1 10; 10 1", "1 10; 1 10", "value_mismatch"],
  ["one column permutation for all rows", "1 a; 2 b", "b 2; a 1", "strict"],
  ["twelve look-alike columns in reverse", FLAGS, REVERSED, "strict"],
  ["duplicate column names compare by position", "n n => a b", "n n => a a", "value_mismatch"],
  ["cell text cannot forge a row boundary", "a|text:b c", "a b|text:c", "value_mismatch"],
  ["NULL equals NULL", "null; 1", "1; null", "strict"],
  ["NULL is not zero", "null", "0", "value_mismatch"],
  ["NULL is not the empty string", "null", "t:", "value_mismatch"],
  ["NULL is not NaN", "null", "f:NaN", "value_mismatch"],
  ["NaN equals NaN across kinds", "f:NaN", "d:NaN", "strict"],
  ["opposite infinities", "f:Infinity", "f:-Infinity", "value_mismatch"],
  ["infinity against a finite value", "f:Infinity", "5", "value_mismatch"],
  ["int against padded decimal", "1", "d:1.000000", "strict"],
  ["int against float within tolerance", "1", "1.000001", "strict"],
  ["decimal against float within tolerance", "d:1.000000", "1.000001", "strict"],
  ["NUMERIC against FLOAT8 noise", "d:0.3333333333", "0.3333333333333333", "strict"],
  ["float outside tolerance", "1", "1.0001", "value_mismatch"],
  ["NUMERIC against a rounded FLOAT8", "d:0.33", "0.3333", "value_mismatch"],
  ["adjacent 64-bit ids", "9007199254740992", ID, "value_mismatch"],
  ["adjacent small ids", "1000000", "1000001", "value_mismatch"],
  ["exact sums 890.12 apart", "d:1234567890.12", "d:1234567000.00", "value_mismatch"],
  ["a count against a decimal 4.5 off", "1000000", "d:1000004.5", "value_mismatch"],
  ["a decimal against one more digit", "d:12.34", "d:12.3401", "value_mismatch"],
  ["one quotient at two scales", "d:33.3333333333333333", "d:33.333333333333333333", "strict"],
  [
    "a quotient rounded up at 17 decimals",
    "d:65.0485436893203883",
    "d:65.04854368932038835",
    "strict",
  ],
  ["a quotient times its divisor", "1", "d:0.99999999999999999999", "strict"],
  ["16 digits against 17", "d:3.333333333333333", "d:3.3333333333333333", "strict"],
  ["4 digits against 16", "d:12.34", "d:12.34000000000001", "value_mismatch"],
  [
    "two scales, one unit apart",
    "d:33.3333333333333334",
    "d:33.333333333333333333",
    "value_mismatch",
  ],
  ["tiny decimals", "d:0.0000004", "d:0.0000009", "value_mismatch"],
  ["a tiny rate against integer zero", "d:0.0000004", "0", "value_mismatch"],
  ["a 64-bit id across kinds", ID, `d:${ID}.0`, "strict"],
  ["text is not a number", "t:1", "1", "value_mismatch"],
  ["bool is not a number", "b:true", "1", "value_mismatch"],
  ["timestamps one microsecond apart", "ts:1700000000", "ts:1700000001", "value_mismatch"],
  ["one predicted row cannot pair twice", "1.000001; 1.000002", "1.0000015; 9", "value_mismatch"],
  ["each noisy row pairs once", "1.000001; 1.000002", "1.0000021; 1.0000011", "strict"],
  ["noise must not reorder ties", "2.5000000001 a; 2.4999999999 b", "d:2.5 b; d:2.5 a", "strict"],
  ["an extra predicted column", "1; 2", "1 x; 2 y", "relaxed"],
  ["a missing predicted column", "1 x", "1", "column_mismatch"],
  ["an extra column over wrong rows", "1; 2", "1 x; 3 y", "column_mismatch"],
  ["a cut-off search over 2 rows", SIX_ONES, FIVE_ONES, "value_mismatch, cut off at 250000"],
  ["a cut-off search over 20,000 rows", FOUR, FORTY, "column_mismatch, cut off at 300000"],
  ["swapped look-alike columns", tall("1 0 x; 0 1 y", 2e4), tall("0 1 x; 1 0 y", 2e4), "strict"],
  ["3 look-alike columns rotated", lookAlike(3e4, [0, 1, 2]), lookAlike(3e4, [1, 2, 0]), "strict"],
  [
    "4 look-alike columns reversed",
    lookAlike(9e4, [0, 1, 2, 3]),
    lookAlike(9e4, [3, 2, 1, 0]),
    "strict",
  ],
  [
    "4 look-alike columns before another",
    lookAlike(3e4, [0, 1, 2, 3, 5]),
    lookAlike(3e4, [3, 2, 1, 0, 5]),
    "strict",
  ],
  [
    "2 of 5 look-alike columns, the pair tried last",
    lookAlike(LAST_PAIR_ROWS, [0, 1]),
    lookAlike(LAST_PAIR_ROWS, [2, 3, 4, 1, 0]),
    "relaxed",
  ],
  ["tied rows may swap", SCORES, "10 B; 10 A; 5 C", "strict", [key(0)]],
  ["a tie group may not move", SCORES, "5 C; 10 A; 10 B", "order_mismatch", [key(0)]],
  ["no ORDER BY ignores order", SCORES, "5 C; 10 A; 10 B", "strict", []],
  ["a hidden sort key proves no ties", SCORES, "10 B; 10 A; 5 C", "order_mismatch", [key(null)]],
  [
    "a key the gold header names ties its rows",
    NAMED_SCORES,
    "10 B; 10 A; 5 C",
    "strict",
    BY_SCORE,
  ],
  ["a named key still orders", NAMED_SCORES, "5 C; 10 A; 10 B", "order_mismatch", BY_SCORE],
  ["a name held twice places no key", TWO_SCORES, "10 B; 10 A; 5 C", "order_mismatch", BY_SCORE],
  ["a name the header lacks places no key", SCORES, "10 B; 10 A; 5 C", "order_mismatch", BY_SCORE],
  ["a key with a position keeps it", NAMED_SCORES, "10 B; 10 A; 5 C", "order_mismatch", BY_NAME],
  ["a hidden sort key accepts the gold order", SCORES, SCORES, "strict", [key(0), key(null)]],
  ["tied rows swap under a column permutation", SCORES, "B 10; A 10; C 5", "strict", [key(0)]],
];

// bun hands a done callback to a declared parameter the row leaves empty, so the row arrives
// as one rest argument and its optional ORDER BY keys default to none.
const compares = (...[, gold, pred, expected, keys = []]: (typeof COMPARE_CASES)[number]): void => {
  expect(outcome(compareTables(rows(gold), rows(pred), { orderByKeys: keys }))).toBe(expected);
};
test.each(COMPARE_CASES)("compareTables: %s", compares, HANG_GUARD_MS);

// One pass over 50,000 rows against ten passes over 5,000 rows is the same work in linear time.
// O(N log N) measured 1.1 to 1.7 times, busy host or not, and O(N^2) would be 10 times.
const MAX_TENFOLD_COST_RATIO = 3;
const SCALING_ROUNDS = 2;
function comparePairs(count: number): () => readonly Expected[] {
  const ids = Array.from({ length: count }, (_, id) => id);
  const gold = rows(ids.map((id) => `${id} name-${id % 977} f:${id / 7}`).join("; "));
  const noisy = ids.map((id) => `d:${(id / 7) * (1 + 1e-9)} name-${id % 977} ${id}`);
  const [reversed, same] = [rows(noisy.toReversed().join("; ")), rows(noisy.join("; "))];
  return () => [
    outcome(compareTables(gold, reversed, { orderByKeys: [] })),
    outcome(compareTables(gold, same, { orderByKeys: [key(0)] })),
  ];
}

function elapsedMs(passes: number, run: () => readonly Expected[]): number {
  const started = Bun.nanoseconds();
  for (let pass = 0; pass < passes; pass += 1) expect(run()).toEqual(["strict", "strict"]);
  return (Bun.nanoseconds() - started) / 1e6;
}

test(
  "compareTables costs near linear time from 5,000 to 50,000 rows",
  () => {
    const [large, small] = [comparePairs(50_000), comparePairs(5_000)];
    const rounds = Array.from({ length: SCALING_ROUNDS }, (): [number, number] => [
      elapsedMs(1, large),
      elapsedMs(10, small),
    ]);
    const fastest = (at: 0 | 1): number => Math.min(...rounds.map((round) => round[at]));
    expect(fastest(0)).toBeLessThan(MAX_TENFOLD_COST_RATIO * fastest(1));
  },
  HANG_GUARD_MS,
);
