import type { SQL } from "bun";
import type {
  CanonicalTable,
  CanonicalValue,
  ColumnSchema,
  DbError,
  Result,
  SyntheticInstance,
  SyntheticTable,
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

type TableResult = Result<CanonicalTable, DbError>;

interface SyntheticTarget {
  readonly pool: SQL;
  readonly readOnlyRole: string;
}

const SYNTHETIC_CAPS = { maxRows: 10_000, maxBytes: 16 * 1024 * 1024 };
const SAVEPOINT = "bench_query";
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

function createTableSql(schema: string, { table }: SyntheticTable): string {
  const columns = table.columns.map(
    (column) => `${quoteIdent(column.name)} ${column.sqlType}${column.notNull ? " NOT NULL" : ""}`,
  );
  const key =
    table.primaryKey.length === 0
      ? []
      : [`PRIMARY KEY (${table.primaryKey.map(quoteIdent).join(", ")})`];
  return `CREATE TABLE ${schema}.${quoteIdent(table.name)} (${[...columns, ...key].join(", ")})`;
}

function insertSql(schema: string, { table, rows }: SyntheticTable): string {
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

async function loadInstance(conn: SQL, schema: string, instance: SyntheticInstance): Promise<void> {
  await conn.unsafe(`CREATE SCHEMA ${schema}`);
  for (const synthetic of instance) {
    await conn.unsafe(createTableSql(schema, synthetic));
    if (synthetic.rows.length === 0) continue;
    await conn.unsafe(insertSql(schema, synthetic), synthetic.rows.flat().map(paramText));
  }
}

// The admin role builds the instance, then the queries run as the read-only role in a read-only
// transaction, so a query can neither write nor use superuser-only functions.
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
      await loadInstance(conn, schema, canonical.value);
      await conn.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await conn.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
      await conn.unsafe(`SET LOCAL ROLE ${role}`);
      await conn.unsafe(`SET LOCAL search_path TO ${schema}`);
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
