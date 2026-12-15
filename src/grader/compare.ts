import type { CanonicalTable, CanonicalValue } from "../types/canonical.ts";
import type { OrderByKey } from "../types/sql-ast.ts";
import type { MismatchCategory } from "../types/grade.ts";

const RELATIVE_TOLERANCE = 1e-5;
const ABSOLUTE_TOLERANCE = 1e-6;
// PostgreSQL prints a numeric division with at least 16 significant digits and no fewer decimals
// than either input, so one quotient computed in two orders can print at two scales.
const DIVISION_MIN_SIGNIFICANT_DIGITS = 16;
// Two printings of one number differ by under 1e-15 of it. Screening on floats first compared
// 50,000 mixed-scale rows in 108 ms, against 254 ms on digits alone.
const SAME_NUMBER_SCREEN = 1e-12;
// Spending it all measured 0.4 to 0.6 s.
const MIN_COLUMN_MAPPING_ROW_COMPARISONS = 250_000;
// Four look-alike columns take at most 15 judgments, and every table gets that many, so the row
// count alone cuts no such result off. Spending them all on 100,000 rows measured 2.9 s.
const MIN_JUDGED_MAPPINGS = 15;

export type TableComparison =
  | { readonly strictEx: true; readonly relaxedEx: true }
  | {
      readonly strictEx: false;
      readonly relaxedEx: boolean;
      readonly mismatch: MismatchCategory;
      readonly detail: string;
    };

// Equal tokens mean equal cells. approx is set only for finite numbers. Tolerance absorbs float
// rounding, so two exact numbers match by token or as one number printed at two scales.
interface Cell {
  readonly token: string;
  readonly approx: number | null;
  readonly exact: boolean;
}

type Row = readonly Cell[];
type Mapping = readonly number[];
type Verdict = "match" | "order_mismatch" | "rows_differ";

interface Prepared {
  readonly width: number;
  readonly rows: readonly Row[];
}

function canonicalDecimal(text: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (match === null) return text;
  const whole = (match[2] ?? "").replace(/^0+(?=\d)/, "") || "0";
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  const magnitude = fraction === "" ? whole : `${whole}.${fraction}`;
  return match[1] === "-" && magnitude !== "0" ? `-${magnitude}` : magnitude;
}

function numericCell(canonical: string, exact: boolean): Cell {
  const value = Number(canonical);
  return {
    token: `n:${canonical}`,
    approx: Number.isFinite(value) ? value : null,
    exact,
  };
}

function floatCell(value: number): Cell {
  const canonical = Number.isInteger(value)
    ? BigInt(value).toString()
    : canonicalDecimal(String(value));
  return numericCell(canonical, false);
}

function toCell(value: CanonicalValue): Cell {
  switch (value.kind) {
    case "null":
      return { token: "null", approx: null, exact: false };
    case "bool":
      return { token: `b:${value.value}`, approx: null, exact: false };
    case "float":
      return floatCell(value.value);
    case "int":
    case "decimal":
      return numericCell(canonicalDecimal(value.value), true);
    case "text":
    case "bytes":
    case "date":
    case "timestamp_utc":
    case "json":
      return { token: `${value.kind}:${value.value}`, approx: null, exact: false };
  }
}

function prepare(table: CanonicalTable): Prepared {
  return { width: table.columns.length, rows: table.rows.map((row) => row.map(toCell)) };
}

function decimalsOf(token: string): number {
  const point = token.indexOf(".");
  return point < 0 ? 0 : token.length - point - 1;
}

// The longer printing must lie within half a unit of the shorter one's last digit, ends included.
// The shorter one counts as exact to its 16th significant digit, so 12.34 is not 12.3401.
function sameNumberAtTwoScales(a: string, b: string): boolean {
  const [short, long] = decimalsOf(a) < decimalsOf(b) ? [a, b] : [b, a];
  const [shortScale, longScale] = [decimalsOf(short), decimalsOf(long)];
  const [whole = "", fraction = ""] = short.slice(short.search(/\d/)).split(".");
  const firstDigitAt = whole === "0" ? -fraction.search(/[1-9]|$/) : whole.length;
  const judgedScale = Math.max(shortScale, DIVISION_MIN_SIGNIFICANT_DIGITS - firstDigitAt);
  if (longScale <= judgedScale) return false;
  const units = (token: string): bigint => BigInt(token.slice(2).replace(".", ""));
  const gap = units(short) * 10n ** BigInt(longScale - shortScale) - units(long);
  return 2n * (gap < 0n ? -gap : gap) <= 10n ** BigInt(longScale - judgedScale);
}

function cellsEqual(a: Cell, b: Cell): boolean {
  if (a.token === b.token) return true;
  if (a.approx === null || b.approx === null) return false;
  const gap = Math.abs(a.approx - b.approx);
  const scale = Math.max(Math.abs(a.approx), Math.abs(b.approx));
  if (!a.exact || !b.exact) return gap <= ABSOLUTE_TOLERANCE + RELATIVE_TOLERANCE * scale;
  return gap <= SAME_NUMBER_SCREEN * Math.max(1, scale) && sameNumberAtTwoScales(a.token, b.token);
}

// Cells within tolerance sort as ties, so float noise cannot reorder rows that later cells tell apart.
function compareCells(a: Cell, b: Cell): number {
  if (cellsEqual(a, b)) return 0;
  if (a.approx !== null && b.approx !== null && a.approx !== b.approx) {
    return a.approx < b.approx ? -1 : 1;
  }
  return a.token < b.token ? -1 : 1;
}

function compareRows(a: Row, b: Row): number {
  for (const [index, cell] of a.entries()) {
    const other = b[index];
    const order = other === undefined ? 1 : compareCells(cell, other);
    if (order !== 0) return order;
  }
  return 0;
}

function project(row: Row, mapping: Mapping): Row {
  return mapping.flatMap((column) => row[column] ?? []);
}

// Length prefixes keep ("a|b") and ("a", "b") apart whatever characters the cells hold.
function exactKey(row: Row): string {
  return row.map((cell) => `${cell.token.length}:${cell.token}`).join("");
}

function rowsEqual(gold: Row, pred: Row): boolean {
  return (
    gold.length === pred.length &&
    gold.every((cell, index) => {
      const other = pred[index];
      return other !== undefined && cellsEqual(cell, other);
    })
  );
}

// Exact keys cancel first. The leftovers pair in sorted order, so one predicted row can never
// satisfy two gold rows.
function sameBag(gold: readonly Row[], pred: readonly Row[]): boolean {
  if (gold.length !== pred.length) return false;
  const unmatched = new Map<string, number>();
  for (const row of gold) {
    const key = exactKey(row);
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
  const loosePred: Row[] = [];
  for (const row of pred) {
    const key = exactKey(row);
    const count = unmatched.get(key) ?? 0;
    if (count > 0) unmatched.set(key, count - 1);
    else loosePred.push(row);
  }
  if (loosePred.length === 0) return true;
  const looseGold = gold.filter((row) => {
    const key = exactKey(row);
    const count = unmatched.get(key) ?? 0;
    if (count > 0) unmatched.set(key, count - 1);
    return count > 0;
  });
  looseGold.sort(compareRows);
  loosePred.sort(compareRows);
  return looseGold.every((row, index) => {
    const other = loosePred[index];
    return other !== undefined && rowsEqual(row, other);
  });
}

// A sort key outside the output hides its ties, so every row must keep its gold position.
function tieGroupStarts(rows: readonly Row[], keys: readonly OrderByKey[]): number[] {
  const columns = keys.map((key) => key.outputIndex);
  const starts: number[] = [];
  let previous: Row | undefined;
  for (const [index, row] of rows.entries()) {
    const before = previous;
    const tied =
      before !== undefined &&
      columns.every((column) => {
        const a = column === null ? undefined : before[column];
        const b = column === null ? undefined : row[column];
        return a !== undefined && b !== undefined && cellsEqual(a, b);
      });
    if (!tied) starts.push(index);
    previous = row;
  }
  return starts;
}

function sameOrder(
  gold: readonly Row[],
  pred: readonly Row[],
  keys: readonly OrderByKey[],
): boolean {
  if (gold.length !== pred.length) return false;
  const starts = tieGroupStarts(gold, keys);
  return starts.every((start, group) => {
    const end = starts[group + 1] ?? gold.length;
    return sameBag(gold.slice(start, end), pred.slice(start, end));
  });
}

function sortedColumn(table: Prepared, column: number): Cell[] {
  return table.rows.flatMap((row) => row[column] ?? []).sort(compareCells);
}

// A gold column can only map to a predicted column that holds the same bag of cells.
function candidateColumns(gold: Prepared, pred: Prepared): number[][] {
  const predColumns = Array.from({ length: pred.width }, (_, column) => sortedColumn(pred, column));
  return Array.from({ length: gold.width }, (_, goldColumn) => {
    const cells = sortedColumn(gold, goldColumn);
    const matches = predColumns.flatMap((other, predColumn) =>
      cells.every((cell, index) => {
        const twin = other[index];
        return twin !== undefined && cellsEqual(cell, twin);
      })
        ? [predColumn]
        : [],
    );
    return matches.sort((a, b) => Number(b === goldColumn) - Number(a === goldColumn));
  });
}

interface Compared {
  readonly gold: Prepared;
  readonly pred: Prepared;
  readonly keys: readonly OrderByKey[];
}

interface MappingSearch extends Compared {
  readonly candidates: readonly Mapping[];
  rowComparisonsLeft: number;
  best: Verdict;
}

interface Searched {
  readonly verdict: Verdict;
  readonly cutOff: boolean;
}

// A mapping shorter than the gold width is a prefix, which only has to match as a bag.
function judgeMapping({ gold, pred, keys }: Compared, mapping: Mapping): Verdict {
  const goldRows = gold.rows.map((row) => row.slice(0, mapping.length));
  const predRows = pred.rows.map((row) => project(row, mapping));
  if (mapping.length < gold.width) return sameBag(goldRows, predRows) ? "match" : "rows_differ";
  if (keys.length > 0 && sameOrder(goldRows, predRows, keys)) return "match";
  if (!sameBag(goldRows, predRows)) return "rows_differ";
  return keys.length > 0 ? "order_mismatch" : "match";
}

// Judging a mapping reads every row, so it costs one comparison per gold row. A mapping the
// budget refuses reads as rows_differ, and the negative balance marks the search as cut off.
function judgeWithinBudget(search: MappingSearch, mapping: Mapping): Verdict {
  search.rowComparisonsLeft -= search.gold.rows.length;
  return search.rowComparisonsLeft < 0 ? "rows_differ" : judgeMapping(search, mapping);
}

// Matching rows under some column permutation is graph-isomorphism hard in general. Look-alike
// columns are pruned as soon as the mapped prefix stops matching, and the budget caps the rest.
function explore(search: MappingSearch, mapping: Mapping): void {
  const candidates = search.candidates[mapping.length];
  if (candidates === undefined) {
    const verdict = judgeWithinBudget(search, mapping);
    if (verdict !== "rows_differ") search.best = verdict;
    return;
  }
  const options = candidates.filter((column) => !mapping.includes(column));
  // A prefix is judged only where that can prune a choice. One column always matches, one option
  // is no choice, and the last column completes a mapping that is judged in full next.
  const lastColumn = mapping.length + 1 === search.gold.width;
  const pruned = mapping.length > 0 && options.length > 1 && !lastColumn;
  for (const column of options) {
    if (search.best === "match" || search.rowComparisonsLeft < 0) return;
    const next = [...mapping, column];
    if (!pruned || judgeWithinBudget(search, next) !== "rows_differ") explore(search, next);
  }
}

const mappingBudget = (gold: Prepared): number =>
  Math.max(MIN_COLUMN_MAPPING_ROW_COMPARISONS, MIN_JUDGED_MAPPINGS * gold.rows.length);

function searchMapping(gold: Prepared, pred: Prepared, keys: readonly OrderByKey[]): Searched {
  if (pred.width < gold.width || pred.rows.length !== gold.rows.length) {
    return { verdict: "rows_differ", cutOff: false };
  }
  const compared = { gold, pred, keys };
  const identity = Array.from({ length: gold.width }, (_, column) => column);
  if (judgeMapping(compared, identity) === "match") return { verdict: "match", cutOff: false };
  const search: MappingSearch = {
    ...compared,
    candidates: candidateColumns(gold, pred),
    rowComparisonsLeft: mappingBudget(gold),
    best: "rows_differ",
  };
  explore(search, []);
  return { verdict: search.best, cutOff: search.best !== "match" && search.rowComparisonsLeft < 0 };
}

function distinctRows(table: Prepared): Prepared {
  const seen = new Map<string, Row>();
  for (const row of table.rows) seen.set(exactKey(row), row);
  return { width: table.width, rows: [...seen.values()] };
}

function describeMismatch(
  gold: Prepared,
  pred: Prepared,
  verdict: Verdict,
): [MismatchCategory, string] {
  const sameCount = gold.rows.length === pred.rows.length;
  const counts = `gold has ${gold.rows.length} rows, predicted has ${pred.rows.length}`;
  if (sameCount && gold.width !== pred.width) {
    return ["column_mismatch", `gold has ${gold.width} columns, predicted has ${pred.width}`];
  }
  if (sameCount && verdict === "order_mismatch") {
    return ["order_mismatch", "rows match as a multiset but break the gold ORDER BY"];
  }
  const duplicated =
    gold.width === pred.width &&
    searchMapping(distinctRows(gold), distinctRows(pred), []).verdict === "match";
  if (duplicated) return ["duplicate_rows", `distinct rows agree but ${counts}`];
  return sameCount
    ? ["value_mismatch", "no column mapping makes the predicted rows equal the gold rows"]
    : ["row_count_mismatch", counts];
}

// A key that SELECT * hides carries only its column's name, which the gold result's header places.
function placedKeys(keys: readonly OrderByKey[], gold: CanonicalTable): OrderByKey[] {
  return keys.map((key) => {
    if (key.outputIndex !== null || key.outputName === undefined) return key;
    const named = gold.columns.flatMap(({ name }, at) => (name === key.outputName ? [at] : []));
    return named.length === 1 ? { ...key, outputIndex: named[0] ?? null } : key;
  });
}

export function compareTables(
  goldTable: CanonicalTable,
  predTable: CanonicalTable,
  options: { readonly orderByKeys: readonly OrderByKey[] },
): TableComparison {
  const gold = prepare(goldTable);
  const pred = prepare(predTable);
  const keys = placedKeys(options.orderByKeys, goldTable);
  const { verdict, cutOff } = searchMapping(gold, pred, keys);
  if (verdict === "match" && gold.width === pred.width) return { strictEx: true, relaxedEx: true };
  const [mismatch, found] = describeMismatch(gold, pred, verdict);
  const detail = cutOff
    ? `column mapping search cut off after ${mappingBudget(gold)} row comparisons`
    : found;
  return { strictEx: false, relaxedEx: verdict === "match", mismatch, detail };
}
