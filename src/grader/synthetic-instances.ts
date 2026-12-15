import type { CanonicalRow, CanonicalValue } from "../types/canonical.ts";
import type {
  ColumnSchema,
  ForeignKey,
  SchemaCatalog,
  SyntheticInstance,
  TableSchema,
} from "../types/schema.ts";
import type { SqlAstInfo, SqlLiteral } from "../types/sql-ast.ts";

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

export interface ParsedQuery {
  readonly sql: string;
  readonly ast: SqlAstInfo;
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

// Each run of digits reads 9 and each run of letters reads a, so 1970-10 reads 9-9.
const shapeOf = (text: string): string => text.replace(/\p{N}+/gu, "9").replace(/\p{L}+/gu, "a");

// Literals compared with this column come first, then literals the parser tied to no column. Those
// land in a text column with samples only when they look like one of its samples.
function literalPool(column: ColumnSchema, literals: readonly SqlLiteral[]): CanonicalValue[] {
  const name = column.name.toLowerCase();
  const own = literals.filter(
    (literal) => literal.column?.split(".").at(-1)?.toLowerCase() === name,
  );
  const shapes = new Set((column.samples ?? []).map(shapeOf));
  const fits = (value: FilledValue): boolean =>
    shapes.size === 0 || shapes.has(shapeOf(String(value.value)));
  const read = LITERAL_READERS[column.kind];
  const loose = literals
    .filter((literal) => literal.column === null)
    .flatMap(read)
    .filter(fits);
  const pool = new Map<string, FilledValue>();
  for (const value of [...own.flatMap(read), ...loose]) {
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
  const known = column.enumValues ?? column.samples;
  const value = known?.[rest % known.length];
  return value === undefined ? defaultValue(column, rest) : { kind: "text", value };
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

export function namedTables(
  catalog: SchemaCatalog,
  queries: readonly ParsedQuery[],
): TableSchema[] {
  const named = new Set(
    queries.flatMap((query) => query.ast.tables.map((name) => name.toLowerCase())),
  );
  return catalog.tables.filter(
    (table) => named.has(tableKey(table.schema, table.name)) || named.has(table.name.toLowerCase()),
  );
}

export function tablesToFill(
  catalog: SchemaCatalog,
  queries: readonly ParsedQuery[],
): TableSchema[] {
  const byKey = new Map(catalog.tables.map((table) => [tableKey(table.schema, table.name), table]));
  const ordered = new Map<string, TableSchema>();
  for (const table of namedTables(catalog, queries)) {
    addParentsFirst(table, byKey, ordered, new Set());
  }
  return [...ordered.values()];
}

export function instancesOf(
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
