import type {
  CanonicalRow,
  CanonicalTable,
  CanonicalValue,
  ColumnSchema,
  CounterexampleWitness,
  DbError,
  DialectAdapter,
  ForeignKey,
  Result,
  SchemaCatalog,
  SqlAstInfo,
  SqlLiteral,
  SyntheticInstance,
  SyntheticTable,
  TableSchema,
} from "../types.ts";
import { compareTables } from "./compare.ts";

const SYNTHETIC_EVAL_TIMEOUT_MS = 10_000;
const MAX_ROW_ATTEMPTS = 8;
const MS_PER_DAY = 86_400_000;
const FIRST_DAY_MS = Date.UTC(2020, 0, 1);
const NULL: CanonicalValue = { kind: "null" };

type FilledValue = Exclude<CanonicalValue, { readonly kind: "null" }>;
type KeyCell = readonly [column: string, value: CanonicalValue];

// distinctValues 1 forces duplicate rows and ORDER BY ties. parentSpread 1 sends every child to
// one parent, which fans joins out and leaves the other parents unmatched.
interface Scenario {
  readonly seed: number;
  readonly rowsPerTable: number;
  readonly nullRate: number;
  readonly distinctValues: number;
  readonly parentSpread: number;
}

// Smallest first, so the first witness found on the floor, or else among the informed instances,
// is the smallest one there.
const SCENARIOS: readonly Scenario[] = [
  { seed: 53, rowsPerTable: 1, nullRate: 0, distinctValues: 1, parentSpread: 1 },
  { seed: 11, rowsPerTable: 4, nullRate: 0, distinctValues: 4, parentSpread: 4 },
  { seed: 37, rowsPerTable: 5, nullRate: 0, distinctValues: 1, parentSpread: 1 },
  { seed: 23, rowsPerTable: 5, nullRate: 0.4, distinctValues: 3, parentSpread: 3 },
  { seed: 41, rowsPerTable: 6, nullRate: 0.2, distinctValues: 2, parentSpread: 2 },
];

interface ParsedQuery {
  readonly sql: string;
  readonly ast: SqlAstInfo;
}

export interface CounterexampleRequest {
  readonly catalog: SchemaCatalog;
  readonly golds: readonly ParsedQuery[];
  readonly candidate: ParsedQuery;
}

// The tables a floor witness holds empty because only the candidate reads them.
type FloorNote = { readonly candidateAlsoReads?: readonly [string, ...string[]] };

// survived counts the instances where the candidate matched a gold query and is never 0.
// not_applicable means no floor instance judged the candidate, so the candidate shaped nothing.
export type CounterexampleOutcome =
  | ({ readonly kind: "refuted"; readonly witness: CounterexampleWitness } & FloorNote)
  | { readonly kind: "survived"; readonly instancesChecked: number }
  | { readonly kind: "not_applicable"; readonly reason: string };

type Refuted = Extract<CounterexampleOutcome, { readonly kind: "refuted" }>;
type InstanceVerdict =
  Refuted | { readonly kind: "agrees" } | { readonly kind: "invalid"; readonly reason: string };

// The catalog and the gold queries alone shape a floor probe, so the candidate cannot make it
// invalid. An informed probe also takes the candidate's tables and literals, which adds coverage.
interface Probe {
  readonly kind: "floor" | "informed";
  // Tried in order until the loader accepts one.
  readonly attempts: readonly SyntheticInstance[];
}

interface GeneratedTable {
  readonly table: TableSchema;
  readonly rows: CanonicalRow[];
}

interface Generation {
  readonly scenario: Scenario;
  readonly random: () => number;
  readonly literals: readonly SqlLiteral[];
  readonly tables: ReadonlyMap<string, GeneratedTable>;
}

interface TablePlan {
  readonly table: TableSchema;
  readonly pools: ReadonlyMap<string, readonly CanonicalValue[]>;
  readonly seenKeys: Set<string>;
}

type Evaluated = Result<CanonicalTable, DbError>;
type SyntheticEvaluator = Pick<DialectAdapter, "evalOnSyntheticInstance">;

const tableKey = (schema: string, name: string): string => `${schema}.${name}`.toLowerCase();
const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

// A filter constant and its two neighbours land on both sides of >, >= and = predicates.
function aroundNumber({ kind, text }: SqlLiteral): number[] {
  const value = kind === "integer" || kind === "decimal" ? Number(text) : Number.NaN;
  return Number.isFinite(value) ? [value, value + 1, value - 1] : [];
}

function aroundInteger({ kind, text }: SqlLiteral): string[] {
  if (kind !== "integer" || !/^-?\d+$/.test(text)) return [];
  const value = BigInt(text);
  return [value, value + 1n, value - 1n].map(String);
}

function aroundDay({ kind, text }: SqlLiteral): string[] {
  const dated = kind === "string" && /^\d{4}-\d{2}-\d{2}$/.test(text);
  const day = dated ? Date.parse(`${text}T00:00:00Z`) : Number.NaN;
  return Number.isNaN(day) ? [] : [0, 1, -1].map((offset) => isoDay(day + offset * MS_PER_DAY));
}

type LiteralReader = (literal: SqlLiteral) => FilledValue[];
const NO_VALUES: LiteralReader = () => [];

const LITERAL_READERS: Readonly<Record<CanonicalValue["kind"], LiteralReader>> = {
  int: (literal) => aroundInteger(literal).map((value) => ({ kind: "int", value })),
  decimal: (literal) => aroundNumber(literal).map((n) => ({ kind: "decimal", value: String(n) })),
  float: (literal) => aroundNumber(literal).map((value) => ({ kind: "float", value })),
  text: ({ kind, text }) =>
    kind === "string" ? [{ kind: "text", value: text.replaceAll("%", "") }] : [],
  date: (literal) => aroundDay(literal).map((value) => ({ kind: "date", value })),
  bool: NO_VALUES,
  bytes: NO_VALUES,
  timestamp_utc: NO_VALUES,
  json: NO_VALUES,
  null: NO_VALUES,
};

// Literals compared with this column come first, then literals the parser tied to no column.
function literalPool(column: ColumnSchema, literals: readonly SqlLiteral[]): CanonicalValue[] {
  const name = column.name.toLowerCase();
  const own = literals.filter(
    (literal) => literal.column?.split(".").at(-1)?.toLowerCase() === name,
  );
  const loose = literals.filter((literal) => literal.column === null);
  const pool = new Map<string, FilledValue>();
  for (const value of [...own, ...loose].flatMap(LITERAL_READERS[column.kind])) {
    const allowed = column.enumValues === null || column.enumValues.includes(String(value.value));
    if (allowed) pool.set(`${value.kind}:${value.value}`, value);
  }
  return [...pool.values()];
}

function defaultValue(column: ColumnSchema, index: number): CanonicalValue {
  const day = FIRST_DAY_MS + index * MS_PER_DAY;
  switch (column.kind) {
    case "int":
      return { kind: "int", value: String(index + 1) };
    case "decimal":
      return { kind: "decimal", value: `${index + 1}.5` };
    case "float":
      return { kind: "float", value: index + 0.25 };
    case "text":
      return { kind: "text", value: `${column.name}_${index + 1}` };
    case "bool":
      return { kind: "bool", value: index % 2 === 0 };
    case "date":
      return { kind: "date", value: isoDay(day) };
    case "timestamp_utc":
      return { kind: "timestamp_utc", value: String(day * 1000) };
    case "bytes":
      return { kind: "bytes", value: (index + 1).toString(16).padStart(4, "0") };
    case "json":
      return { kind: "json", value: `{"k":${index}}` };
    case "null":
      return NULL;
  }
}

function valueAt(
  column: ColumnSchema,
  pool: readonly CanonicalValue[],
  index: number,
): CanonicalValue {
  const fromPool = pool[index];
  if (fromPool !== undefined) return fromPool;
  const rest = index - pool.length;
  const enumValue = column.enumValues?.[rest % column.enumValues.length];
  return enumValue === undefined ? defaultValue(column, rest) : { kind: "text", value: enumValue };
}

// Returns null when no parent row exists for a NOT NULL key, and [] when the parent table is
// outside the instance, so the columns fall back to plain values.
function parentKeyCells(
  table: TableSchema,
  key: ForeignKey,
  generation: Generation,
): readonly KeyCell[] | null {
  const parent = generation.tables.get(tableKey(key.refSchema, key.refTable));
  if (parent === undefined) return [];
  const { scenario, random } = generation;
  const nullable = key.columns.every(
    (name) => table.columns.find((column) => column.name === name)?.notNull === false,
  );
  const nulls = key.columns.map((name): KeyCell => [name, NULL]);
  if (nullable && random() < scenario.nullRate) return nulls;
  const reachable = Math.min(scenario.parentSpread, parent.rows.length);
  const row = parent.rows[Math.floor(random() * reachable)];
  if (row === undefined) return nullable ? nulls : null;
  return key.columns.map((name, position): KeyCell => {
    const source = parent.table.columns.findIndex(
      (column) => column.name === key.refColumns[position],
    );
    return [name, row[source] ?? NULL];
  });
}

function buildRow(plan: TablePlan, generation: Generation, keyIndex: number): CanonicalRow | null {
  const { table, pools } = plan;
  const { scenario, random } = generation;
  const cells = new Map<string, CanonicalValue>();
  for (const key of table.foreignKeys) {
    const copied = parentKeyCells(table, key, generation);
    if (copied === null) return null;
    for (const [name, value] of copied) cells.set(name, value);
  }
  for (const column of table.columns) {
    if (cells.has(column.name)) continue;
    const pool = pools.get(column.name) ?? [];
    if (table.primaryKey.includes(column.name)) {
      cells.set(column.name, valueAt(column, pool, keyIndex));
    } else if (!column.notNull && random() < scenario.nullRate) {
      cells.set(column.name, NULL);
    } else {
      cells.set(column.name, valueAt(column, pool, Math.floor(random() * scenario.distinctValues)));
    }
  }
  return table.columns.map((column) => cells.get(column.name) ?? NULL);
}

function uniqueRow(plan: TablePlan, generation: Generation, index: number): CanonicalRow | null {
  const { table, seenKeys } = plan;
  for (let attempt = 0; attempt < MAX_ROW_ATTEMPTS; attempt += 1) {
    const row = buildRow(plan, generation, index + attempt * generation.scenario.rowsPerTable);
    if (row === null) return null;
    const key = JSON.stringify(
      table.columns.flatMap((column, at) =>
        table.primaryKey.includes(column.name) ? [row[at]] : [],
      ),
    );
    if (table.primaryKey.length === 0 || !seenKeys.has(key)) {
      seenKeys.add(key);
      return row;
    }
  }
  return null;
}

function fillTable(generated: GeneratedTable, generation: Generation): void {
  const { table, rows } = generated;
  const pools = new Map(
    table.columns.map((column) => [column.name, literalPool(column, generation.literals)]),
  );
  const plan: TablePlan = { table, pools, seenKeys: new Set() };
  for (let index = 0; index < generation.scenario.rowsPerTable; index += 1) {
    const row = uniqueRow(plan, generation, index);
    if (row !== null) rows.push(row);
  }
}

function addParentsFirst(
  table: TableSchema,
  byKey: ReadonlyMap<string, TableSchema>,
  ordered: Map<string, TableSchema>,
  visiting: Set<string>,
): void {
  const key = tableKey(table.schema, table.name);
  if (ordered.has(key) || visiting.has(key)) return;
  visiting.add(key);
  for (const foreignKey of table.foreignKeys) {
    const parent = byKey.get(tableKey(foreignKey.refSchema, foreignKey.refTable));
    if (parent !== undefined) addParentsFirst(parent, byKey, ordered, visiting);
  }
  ordered.set(key, table);
}

function namedTables(catalog: SchemaCatalog, queries: readonly ParsedQuery[]): TableSchema[] {
  const named = new Set(
    queries.flatMap((query) => query.ast.tables.map((name) => name.toLowerCase())),
  );
  return catalog.tables.filter(
    (table) => named.has(tableKey(table.schema, table.name)) || named.has(table.name.toLowerCase()),
  );
}

function tablesToFill(catalog: SchemaCatalog, queries: readonly ParsedQuery[]): TableSchema[] {
  const byKey = new Map(catalog.tables.map((table) => [tableKey(table.schema, table.name), table]));
  const ordered = new Map<string, TableSchema>();
  for (const table of namedTables(catalog, queries)) {
    addParentsFirst(table, byKey, ordered, new Set());
  }
  return [...ordered.values()];
}

function instancesOf(
  tables: readonly TableSchema[],
  queries: readonly ParsedQuery[],
): SyntheticInstance[] {
  const literals = queries.flatMap((query) => query.ast.literals);
  return SCENARIOS.map((scenario) => {
    const generated = tables.map((table): GeneratedTable => ({ table, rows: [] }));
    const generation: Generation = {
      scenario,
      random: mulberry32(scenario.seed),
      literals,
      tables: new Map(
        generated.map((entry) => [tableKey(entry.table.schema, entry.table.name), entry]),
      ),
    };
    for (const entry of generated) fillTable(entry, generation);
    return generated;
  });
}

export function generateInstances(request: CounterexampleRequest): SyntheticInstance[] {
  const queries = [...request.golds, request.candidate];
  const tables = tablesToFill(request.catalog, queries);
  return tables.length === 0 ? [] : instancesOf(tables, queries);
}

// The floor adds the tables only the candidate names, left empty. When they do not load it goes
// without them, and the candidate's missing-table error then counts as a divergence.
function probesFor(request: CounterexampleRequest): Probe[] {
  const { catalog, golds, candidate } = request;
  const goldTables = tablesToFill(catalog, golds);
  const unfilled = namedTables(catalog, [candidate])
    .filter((table) => !goldTables.includes(table))
    .map((table): SyntheticTable => ({ table, rows: [] }));
  if (goldTables.length === 0 && unfilled.length === 0) return [];
  const floor = instancesOf(goldTables, golds);
  // An informed instance equal to its floor instance would only repeat the same evaluation.
  const informed = generateInstances(request).filter(
    (instance, index) => !Bun.deepEquals(instance, floor[index]),
  );
  return [
    ...floor.map((instance): Probe => {
      const attempts = unfilled.length === 0 ? [instance] : [[...instance, ...unfilled], instance];
      return { kind: "floor", attempts };
    }),
    ...informed.map((instance): Probe => ({ kind: "informed", attempts: [instance] })),
  ];
}

const invalid = (what: string, error?: DbError): InstanceVerdict => {
  const cause = error === undefined ? "" : `: ${error.kind}: ${error.message}`;
  return { kind: "invalid", reason: `${what}${cause}` };
};

// A handful of rows that the gold query handles gives an honest query no reason to fail or time
// out, so any candidate error there is a divergence. No gold result means no judgment.
function judgeInstance(
  request: CounterexampleRequest,
  instance: SyntheticInstance,
  results: readonly Evaluated[],
): InstanceVerdict {
  const queries = request.golds.length + 1;
  const candidate = results[request.golds.length];
  if (candidate === undefined) {
    throw new Error(`the adapter returned ${results.length} of ${queries} results`);
  }
  const golds = request.golds.flatMap((gold, index) => {
    const result = results[index];
    return result?.ok === true ? [{ table: result.value, orderByKeys: gold.ast.orderByKeys }] : [];
  });
  const [firstGold] = golds;
  if (firstGold === undefined) {
    const goldResults = results.slice(0, request.golds.length);
    const [error] = goldResults.flatMap((result) => (result.ok ? [] : [result.error]));
    return invalid("no gold query ran on the synthetic data", error);
  }
  const agrees =
    candidate.ok &&
    golds.some(
      ({ table, orderByKeys }) => compareTables(table, candidate.value, { orderByKeys }).strictEx,
    );
  if (agrees) return { kind: "agrees" };
  return { kind: "refuted", witness: { instance, gold: firstGold.table, candidate } };
}

// Tied rows can leave a query without one right answer, and then the stored row order picks it.
// A gold result that changes when every table is stored in reverse convicts no one.
async function judgeBothOrders(
  evaluator: SyntheticEvaluator,
  request: CounterexampleRequest,
  instance: SyntheticInstance,
  before: readonly Evaluated[],
): Promise<InstanceVerdict> {
  const verdict = judgeInstance(request, instance, before);
  if (verdict.kind !== "refuted") return verdict;
  const reversed = instance.map(({ table, rows }) => ({ table, rows: rows.toReversed() }));
  const sqls = request.golds.map((gold) => gold.sql);
  const after = await evaluator.evalOnSyntheticInstance(reversed, sqls, SYNTHETIC_EVAL_TIMEOUT_MS);
  if (!after.ok) return invalid("the reversed synthetic instance did not load", after.error);
  const moved = request.golds.some(({ ast }, index) => {
    const [first, second] = [before[index], after.value[index]];
    if (first?.ok !== true || second?.ok !== true) return first?.ok !== second?.ok;
    return !compareTables(first.value, second.value, { orderByKeys: ast.orderByKeys }).strictEx;
  });
  return moved ? invalid("the gold result depends on row order") : verdict;
}

async function judgeProbe(
  evaluator: SyntheticEvaluator,
  request: CounterexampleRequest,
  attempts: readonly SyntheticInstance[],
): Promise<InstanceVerdict> {
  const sqls = [...request.golds.map((gold) => gold.sql), request.candidate.sql];
  let failure: DbError | undefined;
  for (const instance of attempts) {
    const load = await evaluator.evalOnSyntheticInstance(instance, sqls, SYNTHETIC_EVAL_TIMEOUT_MS);
    if (load.ok) return judgeBothOrders(evaluator, request, instance, load.value);
    failure = load.error;
  }
  return invalid("the synthetic instance did not load", failure);
}

// A floor instance holds the tables outside the gold's key closure empty, where an honest join
// through an undeclared key finds no rows, so the grade names them.
function onFloor(refuted: Refuted, request: CounterexampleRequest): Refuted {
  const goldTables = tablesToFill(request.catalog, request.golds);
  const extra = refuted.witness.instance.filter(({ table }) => !goldTables.includes(table));
  const [first, ...rest] = extra.map(({ table }) => `${table.schema}.${table.name}`);
  return first === undefined ? refuted : { ...refuted, candidateAlsoReads: [first, ...rest] };
}

export async function findCounterexample(
  evaluator: SyntheticEvaluator,
  request: CounterexampleRequest,
): Promise<CounterexampleOutcome> {
  let instancesChecked = 0;
  let reason = "no query names a catalog table";
  for (const { kind, attempts } of probesFor(request)) {
    const verdict = await judgeProbe(evaluator, request, attempts);
    if (verdict.kind === "refuted") return kind === "floor" ? onFloor(verdict, request) : verdict;
    if (verdict.kind === "agrees") instancesChecked += 1;
    else if (kind === "floor") reason = verdict.reason;
  }
  return instancesChecked > 0
    ? { kind: "survived", instancesChecked }
    : { kind: "not_applicable", reason };
}
