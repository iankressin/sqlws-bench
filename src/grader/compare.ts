import type { CanonicalTable, CanonicalValue, MismatchCategory, OrderByKey } from "../types.ts";

const RELATIVE_TOLERANCE = 1e-5;
const ABSOLUTE_TOLERANCE = 1e-6;
const MAX_COLUMN_MAPPING_STEPS = 1_000;

export type TableComparison =
  | { readonly strictEx: true; readonly relaxedEx: true }
  | {
      readonly strictEx: false;
      readonly relaxedEx: boolean;
      readonly mismatch: MismatchCategory;
      readonly detail: string;
    };

// Equal tokens mean equal cells. approx is set only for finite numbers, and integral marks an
// exact integer, which never matches another exact integer by tolerance.
interface Cell {
  readonly token: string;
  readonly approx: number | null;
  readonly integral: boolean;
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
    integral: exact && /^-?\d+$/.test(canonical),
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
      return { token: "null", approx: null, integral: false };
    case "bool":
      return { token: `b:${value.value}`, approx: null, integral: false };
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
      return { token: `${value.kind}:${value.value}`, approx: null, integral: false };
  }
}

function prepare(table: CanonicalTable): Prepared {
  return { width: table.columns.length, rows: table.rows.map((row) => row.map(toCell)) };
}

function cellsEqual(a: Cell, b: Cell): boolean {
  if (a.token === b.token) return true;
  if (a.approx === null || b.approx === null) return false;
  if (a.integral && b.integral) return false;
  const scale = Math.max(Math.abs(a.approx), Math.abs(b.approx));
  return Math.abs(a.approx - b.approx) <= ABSOLUTE_TOLERANCE + RELATIVE_TOLERANCE * scale;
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
  stepsLeft: number;
  best: Verdict;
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

// Matching rows under some column permutation is graph-isomorphism hard in general. Look-alike
// columns are pruned as soon as the mapped prefix stops matching, and the step budget caps the rest.
function explore(search: MappingSearch, mapping: Mapping): void {
  if (search.best === "match" || search.stepsLeft <= 0) return;
  search.stepsLeft -= 1;
  const options = search.candidates[mapping.length];
  if (options === undefined) {
    const verdict = judgeMapping(search, mapping);
    if (verdict !== "rows_differ") search.best = verdict;
    return;
  }
  for (const column of options) {
    const next = [...mapping, column];
    const viable = options.length === 1 || judgeMapping(search, next) !== "rows_differ";
    if (!mapping.includes(column) && viable) explore(search, next);
  }
}

function bestVerdict(gold: Prepared, pred: Prepared, keys: readonly OrderByKey[]): Verdict {
  if (pred.width < gold.width || pred.rows.length !== gold.rows.length) return "rows_differ";
  const compared = { gold, pred, keys };
  const identity = Array.from({ length: gold.width }, (_, column) => column);
  if (judgeMapping(compared, identity) === "match") return "match";
  const search: MappingSearch = {
    ...compared,
    candidates: candidateColumns(gold, pred),
    stepsLeft: MAX_COLUMN_MAPPING_STEPS,
    best: "rows_differ",
  };
  explore(search, []);
  return search.best;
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
    bestVerdict(distinctRows(gold), distinctRows(pred), []) === "match";
  if (duplicated) return ["duplicate_rows", `distinct rows agree but ${counts}`];
  return sameCount
    ? ["value_mismatch", "no column mapping makes the predicted rows equal the gold rows"]
    : ["row_count_mismatch", counts];
}

export function compareTables(
  goldTable: CanonicalTable,
  predTable: CanonicalTable,
  options: { readonly orderByKeys: readonly OrderByKey[] },
): TableComparison {
  const gold = prepare(goldTable);
  const pred = prepare(predTable);
  const verdict = bestVerdict(gold, pred, options.orderByKeys);
  if (verdict === "match" && gold.width === pred.width) return { strictEx: true, relaxedEx: true };
  const [mismatch, detail] = describeMismatch(gold, pred, verdict);
  return { strictEx: false, relaxedEx: verdict === "match", mismatch, detail };
}
