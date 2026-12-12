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

interface SyntheticTarget {
  readonly pool: SQL;
  readonly readOnlyRole: string;
}

const SYNTHETIC_CAPS = { maxRows: 10_000, maxBytes: 16 * 1024 * 1024 };
const SAVEPOINT = "bench_query";
const TABLE_SAVEPOINT = "bench_table";
const ROW_SAVEPOINT = "bench_row";
const INTEGRITY_VIOLATION_CLASS = "23";
const CANONICAL_TYPE_SQL = "SELECT format_type(to_regtype($1), to_regtypemod($1))";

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

function createTableSql(schema: string, table: TableSchema): string {
  const columns = table.columns.map(
    (column) => `${quoteIdent(column.name)} ${column.sqlType}${column.notNull ? " NOT NULL" : ""}`,
  );
  const key =
    table.primaryKey.length === 0
      ? []
      : [`PRIMARY KEY (${table.primaryKey.map(quoteIdent).join(", ")})`];
  return `CREATE TABLE ${schema}.${quoteIdent(table.name)} (${[...columns, ...key].join(", ")})`;
}

function insertSql(schema: string, table: TableSchema, rows: readonly CanonicalRow[]): string {
  const width = table.columns.length;
  const tuples = rows.map((row, r) => {
    const cells = row.map((value, c) =>
      placeholder(r * width + c + 1, value, table.columns[c]?.sqlType ?? "text"),
    );
    return `(${cells.join(", ")})`;
  });
  const columns = table.columns.map((column) => quoteIdent(column.name)).join(", ");
  return `INSERT INTO ${schema}.${quoteIdent(table.name)} (${columns}) VALUES ${tuples.join(", ")}`;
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

async function createTables(conn: SQL, schema: string, instance: SyntheticInstance): Promise<void> {
  await conn.unsafe(`CREATE SCHEMA ${schema}`);
  for (const { table } of instance) {
    await conn.unsafe(createTableSql(schema, table));
    await applyRules(conn, `${schema}.${quoteIdent(table.name)}`, table.ruleSql);
  }
}

function foreignKeysInto(
  schema: string,
  parent: TableSchema,
  instance: SyntheticInstance,
): string[] {
  const names = (columns: readonly string[]): string => columns.map(quoteIdent).join(", ");
  const to = `REFERENCES ${schema}.${quoteIdent(parent.name)}`;
  return instance.flatMap(({ table }) =>
    table.foreignKeys
      .filter((key) => key.refSchema === parent.schema && key.refTable === parent.name)
      .map((key) => {
        const from = `ALTER TABLE ${schema}.${quoteIdent(table.name)} ADD FOREIGN KEY`;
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
async function insertRows(conn: SQL, schema: string, synthetic: SyntheticTable): Promise<boolean> {
  const { table, rows } = synthetic;
  const inserted = async (savepoint: string, subset: readonly CanonicalRow[]): Promise<boolean> => {
    await conn.unsafe(`SAVEPOINT ${savepoint}`);
    try {
      await conn.unsafe(insertSql(schema, table, subset), subset.flat().map(paramText));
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
    await conn.unsafe(insertSql(schema, table, survivors), survivors.flat().map(paramText));
  }
  return false;
}

// Leaving a row out can orphan the rows that point at it. Once a table has lost a row, the admin
// role declares each foreign key into it, so those rows break a rule and are left out too.
async function loadRows(
  conn: SQL,
  schema: string,
  role: string,
  instance: SyntheticInstance,
): Promise<void> {
  for (const synthetic of instance) {
    const complete = await insertRows(conn, schema, synthetic);
    const keys = complete ? [] : foreignKeysInto(schema, synthetic.table, instance);
    if (keys.length === 0) continue;
    await conn.unsafe("RESET ROLE");
    for (const key of keys) await conn.unsafe(key);
    await conn.unsafe(`SET LOCAL ROLE ${role}`);
  }
}

// The admin role builds the empty tables. The read-only role inserts the rows and runs the
// queries, so no rule expression or query runs as a superuser, and the queries cannot write.
export async function evalOnSyntheticInstance(
  target: SyntheticTarget,
  instance: SyntheticInstance,
  sqls: readonly string[],
  timeoutMs: number,
): DbResult<readonly TableResult[]> {
  const checked = await Promise.all(
    sqls.map(async (sql) => ({ sql, verdict: await validateSelect(sql) })),
  );
  const schema = quoteIdent(`bench_synth_${crypto.randomUUID().replaceAll("-", "")}`);
  const role = quoteIdent(target.readOnlyRole);
  const evaluated = await inTransaction(
    target.pool,
    "READ WRITE",
    timeoutMs,
    async (conn): DbResult<readonly TableResult[]> => {
      const canonical = await withCanonicalTypes(conn, instance);
      if (!canonical.ok) return canonical;
      await createTables(conn, schema, canonical.value);
      await conn.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await conn.unsafe(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
      await conn.unsafe(`SET LOCAL ROLE ${role}`);
      await conn.unsafe(`SET LOCAL search_path TO ${schema}`);
      await loadRows(conn, schema, role, canonical.value);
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
