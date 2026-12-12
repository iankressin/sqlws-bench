import { SQL } from "bun";
import type {
  CanonicalRow,
  CanonicalTable,
  CanonicalValue,
  ColumnSchema,
  DbError,
  Result,
  SyntheticInstance,
  SyntheticTable,
  TableSchema,
} from "../../types.ts";
import type { CopySession } from "./copy.ts";
import {
  type DbResult,
  fetchCapped,
  inTransaction,
  quoteIdent,
  rollBack,
  toDbError,
  validateSelect,
} from "./driver.ts";
import { applyRules } from "./rules.ts";

type TableResult = Result<CanonicalTable, DbError>;

const SYNTHETIC_CAPS = { maxRows: 10_000, maxBytes: 16 * 1024 * 1024 };
const SAVEPOINT = "bench_query";
const TABLE_SAVEPOINT = "bench_table";
const ROW_SAVEPOINT = "bench_row";
const INTEGRITY_VIOLATION_CLASS = "23";
const CANONICAL_TYPE_SQL = "SELECT format_type(to_regtype($1), to_regtypemod($1))";
// A plan can decide whether a query fails, so the verdict must not follow what the server, the
// database or the role sets. Every planner setting takes its built-in value, with three fixed.
const PIN_PLANNER_SQL = `SELECT pg_catalog.set_config(name, boot_val, true) FROM pg_catalog.pg_settings
  WHERE category LIKE 'Query Tuning%' OR name IN ('work_mem', 'hash_mem_multiplier');
SELECT pg_catalog.set_config('max_parallel_workers_per_gather', '0', true),
  pg_catalog.set_config('jit', 'off', true), pg_catalog.set_config('cursor_tuple_fraction', '1', true)`;

// to_regtype returns NULL for an unknown type and raises an error for text that is no type name.
async function canonicalType(conn: SQL, sqlType: string): Promise<Result<string, string>> {
  try {
    const rows = await conn.unsafe<unknown[][]>(CANONICAL_TYPE_SQL, [sqlType]).values();
    const name = rows[0]?.[0];
    return typeof name === "string"
      ? { ok: true, value: name }
      : { ok: false, error: "no such type" };
  } catch (error) {
    return { ok: false, error: toDbError(error).message };
  }
}

// DDL and casts paste the type text, so only the server's spelling of a type it knows reaches them.
async function withCanonicalTypes(
  conn: SQL,
  instance: SyntheticInstance,
): DbResult<SyntheticInstance> {
  const canonical = new Map<string, Result<string, string>>();
  const tables: SyntheticTable[] = [];
  for (const { table, rows } of instance) {
    const columns: ColumnSchema[] = [];
    for (const column of table.columns) {
      const resolved = canonical.get(column.sqlType) ?? (await canonicalType(conn, column.sqlType));
      if (!resolved.ok) {
        const type = JSON.stringify(column.sqlType);
        const message = `Column ${table.name}.${column.name} has unsupported type ${type}: ${resolved.error}.`;
        return { ok: false, error: { kind: "rejected", message } };
      }
      canonical.set(column.sqlType, resolved);
      columns.push({ ...column, sqlType: resolved.value });
    }
    tables.push({ table: { ...table, columns }, rows });
  }
  return { ok: true, value: tables };
}

function paramText(value: CanonicalValue): string | null {
  switch (value.kind) {
    case "null":
      return null;
    case "bool":
      return value.value ? "true" : "false";
    case "float":
      return String(value.value);
    case "bytes":
      return `\\x${value.value}`;
    case "int":
    case "decimal":
    case "text":
    case "date":
    case "timestamp_utc":
    case "json":
      return value.value;
  }
}

function placeholder(index: number, value: CanonicalValue, sqlType: string): string {
  if (value.kind !== "timestamp_utc") return `$${index}::${sqlType}`;
  return `(TIMESTAMPTZ 'epoch' + $${index}::bigint * INTERVAL '1 microsecond')::${sqlType}`;
}

const nameOf = (table: TableSchema): string =>
  `${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;

function createTableSql(table: TableSchema): string {
  const columns = table.columns.map(
    (column) => `${quoteIdent(column.name)} ${column.sqlType}${column.notNull ? " NOT NULL" : ""}`,
  );
  const key =
    table.primaryKey.length === 0
      ? []
      : [`PRIMARY KEY (${table.primaryKey.map(quoteIdent).join(", ")})`];
  return `CREATE TABLE ${nameOf(table)} (${[...columns, ...key].join(", ")})`;
}

function insertSql(table: TableSchema, rows: readonly CanonicalRow[]): string {
  const width = table.columns.length;
  const tuples = rows.map((row, r) => {
    const cells = row.map((value, c) =>
      placeholder(r * width + c + 1, value, table.columns[c]?.sqlType ?? "text"),
    );
    return `(${cells.join(", ")})`;
  });
  const columns = table.columns.map((column) => quoteIdent(column.name)).join(", ");
  return `INSERT INTO ${nameOf(table)} (${columns}) VALUES ${tuples.join(", ")}`;
}

// Rolling back to the savepoint after every query also undoes any setting the query changed.
async function runIsolated(conn: SQL, sql: string, timeoutMs: number): Promise<TableResult> {
  await conn.unsafe(`SAVEPOINT ${SAVEPOINT}`);
  try {
    const read = await fetchCapped(conn, sql, { ...SYNTHETIC_CAPS, timeoutMs });
    if (!read.ok) return read;
    if (!read.value.truncated) return { ok: true, value: read.value.table };
    const message = `Result exceeds ${SYNTHETIC_CAPS.maxRows} rows or ${SYNTHETIC_CAPS.maxBytes} bytes.`;
    return { ok: false, error: { kind: "runtime", message } };
  } catch (error) {
    return { ok: false, error: toDbError(error) };
  } finally {
    await rollBack(conn, `ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
  }
}

async function createTables(conn: SQL, instance: SyntheticInstance): Promise<void> {
  for (const { table } of instance) {
    await conn.unsafe(createTableSql(table));
    await applyRules(conn, nameOf(table), table.ruleSql);
  }
}

function foreignKeysInto(parent: TableSchema, instance: SyntheticInstance): string[] {
  const names = (columns: readonly string[]): string => columns.map(quoteIdent).join(", ");
  const to = `REFERENCES ${nameOf(parent)}`;
  return instance.flatMap(({ table }) =>
    table.foreignKeys
      .filter((key) => key.refSchema === parent.schema && key.refTable === parent.name)
      .map((key) => {
        const from = `ALTER TABLE ${nameOf(table)} ADD FOREIGN KEY`;
        return `${from} (${names(key.columns)}) ${to} (${names(key.refColumns)})`;
      }),
  );
}

// Rows sorted by value. Equal rows rank in the direction that an instance and its row-reversed
// copy share, so both keep the same rows and store them in mirrored order.
function canonicalOrder(rows: readonly CanonicalRow[]): { at: number; row: CanonicalRow }[] {
  const keyed = rows.map((row, at) => ({ at, row, key: JSON.stringify(row) }));
  // JSON text holds no line break, so two orders join to the same text only when they are equal.
  const joined = (order: typeof keyed): string => order.map(({ key }) => key).join("\n");
  const backward = joined(keyed) > joined(keyed.toReversed());
  const rank = (at: number): number => (backward ? rows.length - 1 - at : at);
  return keyed.sort((a, b) => {
    if (a.key === b.key) return rank(a.at) - rank(b.at);
    return a.key < b.key ? -1 : 1;
  });
}

// A row that breaks a rule of its table is one the source database could not hold, so it is left
// out. The canonical order picks which rows stay, then they load in the order the instance gave.
async function insertRows(conn: SQL, synthetic: SyntheticTable): Promise<boolean> {
  const { table, rows } = synthetic;
  const inserted = async (savepoint: string, subset: readonly CanonicalRow[]): Promise<boolean> => {
    await conn.unsafe(`SAVEPOINT ${savepoint}`);
    try {
      await conn.unsafe(insertSql(table, subset), subset.flat().map(paramText));
      return true;
    } catch (error) {
      const sqlState = error instanceof SQL.PostgresError ? error.errno : undefined;
      if (sqlState?.startsWith(INTEGRITY_VIOLATION_CLASS) !== true) throw error;
      await rollBack(conn, `ROLLBACK TO SAVEPOINT ${savepoint}`);
      return false;
    }
  };
  if (rows.length === 0 || (await inserted(TABLE_SAVEPOINT, rows))) return true;
  const kept = new Set<number>();
  for (const { at, row } of canonicalOrder(rows)) {
    if (await inserted(ROW_SAVEPOINT, [row])) kept.add(at);
  }
  await rollBack(conn, `ROLLBACK TO SAVEPOINT ${TABLE_SAVEPOINT}`);
  const survivors = rows.filter((_, at) => kept.has(at));
  if (survivors.length > 0) {
    await conn.unsafe(insertSql(table, survivors), survivors.flat().map(paramText));
  }
  return false;
}

// Leaving a row out can orphan the rows that point at it. Once a table has lost a row, each
// foreign key into it is declared, so those rows break a rule and are left out too.
async function loadRows(conn: SQL, instance: SyntheticInstance): Promise<void> {
  for (const synthetic of instance) {
    const complete = await insertRows(conn, synthetic);
    const keys = complete ? [] : foreignKeysInto(synthetic.table, instance);
    for (const key of keys) await conn.unsafe(key);
  }
}

// One evaluation per schema of a copy at a time. Two that built the same names would wait on
// each other's uncommitted rows, and taking the locks in key order keeps them from deadlocking.
function lockKey(schema: string): bigint {
  const digest = new Bun.CryptoHasher("sha256").update(schema).digest();
  return new DataView(digest.buffer, digest.byteOffset).getBigInt64(0);
}

// A schema the task's search path lacks goes last, so a name the task database resolves keeps
// its meaning.
async function enterCopy(
  conn: SQL,
  { environment }: CopySession,
  instance: SyntheticInstance,
): Promise<void> {
  const schemas = [...new Set(instance.map(({ table }) => table.schema))];
  const off = schemas.filter((schema) => !environment.path.includes(schema));
  const path = [environment.searchPath, ...off.map(quoteIdent)].join(", ");
  await conn.unsafe("SELECT pg_catalog.set_config('search_path', $1, true)", [path]);
  const keys = [...new Set(schemas.map(lockKey))].toSorted((a, b) => (a < b ? -1 : 1));
  const missing = schemas.filter((schema) => !environment.schemas.includes(schema));
  const statements = [
    PIN_PLANNER_SQL,
    ...keys.map((key) => `SELECT pg_catalog.pg_advisory_xact_lock(${key})`),
    ...missing.map((schema) => `CREATE SCHEMA ${quoteIdent(schema)}`),
  ];
  await conn.unsafe(statements.join("; "));
}

// The session is the read-only role's own login to a copy that holds no row of the source. It
// builds the tables under their real names, loads and queries them, and always rolls back.
export async function evalOnSyntheticInstance(
  session: CopySession,
  instance: SyntheticInstance,
  sqls: readonly string[],
  timeoutMs: number,
): DbResult<readonly TableResult[]> {
  const checked = await Promise.all(
    sqls.map(async (sql) => ({ sql, verdict: await validateSelect(sql) })),
  );
  const evaluated = await inTransaction(
    session.client,
    "READ WRITE",
    timeoutMs,
    async (conn): DbResult<readonly TableResult[]> => {
      await enterCopy(conn, session, instance);
      const canonical = await withCanonicalTypes(conn, instance);
      if (!canonical.ok) return canonical;
      await createTables(conn, canonical.value);
      await loadRows(conn, canonical.value);
      await conn.unsafe("SET TRANSACTION READ ONLY");
      const results: TableResult[] = [];
      for (const { sql, verdict } of checked) {
        results.push(verdict.ok ? await runIsolated(conn, sql, timeoutMs) : verdict);
      }
      return { ok: true, value: results };
    },
  );
  return evaluated.ok ? evaluated.value : evaluated;
}
