import type { SQL } from "bun";
import type {
  CanonicalTable,
  CanonicalValue,
  DbError,
  Result,
  SyntheticInstance,
  SyntheticTable,
} from "../../types.ts";
import { fetchCapped, inTransaction, quoteIdent, toDbError, validateSelect } from "./driver.ts";

type TableResult = Result<CanonicalTable, DbError>;

interface SyntheticTarget {
  readonly pool: SQL;
  readonly readOnlyRole: string;
}

const SYNTHETIC_CAPS = { maxRows: 10_000, maxBytes: 16 * 1024 * 1024 };
const SAVEPOINT = "bench_query";
const WORD = "[a-z_][a-z0-9_]*";
const MODIFIER = String.raw`(?:\(\d+(?:,\d+)?\))?`;
const SCHEMA = `(?:(?:"[^"]+"|${WORD})\\.)?`;
// DDL and casts paste the type text, so only format_type spellings such as numeric(10,2),
// timestamp(3) with time zone, or pg_catalog.int4[] may pass.
const SQL_TYPE_RE = new RegExp(
  `^${SCHEMA}${WORD}${MODIFIER}(?:(?: ${WORD})+${MODIFIER})?(?:\\[\\])?$`,
);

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
async function runIsolated(conn: SQL, sql: string): Promise<TableResult> {
  await conn.unsafe(`SAVEPOINT ${SAVEPOINT}`);
  try {
    const rows = await fetchCapped(conn, sql, SYNTHETIC_CAPS);
    if (!rows.truncated) return { ok: true, value: rows.table };
    const message = `Result exceeds ${SYNTHETIC_CAPS.maxRows} rows or ${SYNTHETIC_CAPS.maxBytes} bytes.`;
    return { ok: false, error: { kind: "runtime", message } };
  } catch (error) {
    return { ok: false, error: toDbError(error) };
  } finally {
    await conn.unsafe(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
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
): Promise<Result<readonly TableResult[], DbError>> {
  const odd = instance
    .flatMap(({ table }) => table.columns.map((column) => ({ table: table.name, column })))
    .find(({ column }) => !SQL_TYPE_RE.test(column.sqlType));
  if (odd !== undefined) {
    const type = JSON.stringify(odd.column.sqlType);
    const message = `Column ${odd.table}.${odd.column.name} has unsupported type ${type}.`;
    return { ok: false, error: { kind: "rejected", message } };
  }
  const checked = await Promise.all(
    sqls.map(async (sql) => ({ sql, verdict: await validateSelect(sql) })),
  );
  const schema = quoteIdent(`bench_synth_${crypto.randomUUID().replaceAll("-", "")}`);
  const role = quoteIdent(target.readOnlyRole);
  return inTransaction(target.pool, "READ WRITE", timeoutMs, async (conn) => {
    await loadInstance(conn, schema, instance);
    await conn.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await conn.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
    await conn.unsafe(`SET LOCAL ROLE ${role}`);
    await conn.unsafe(`SET LOCAL search_path TO ${schema}`);
    await conn.unsafe("SET TRANSACTION READ ONLY");
    const results: TableResult[] = [];
    for (const { sql, verdict } of checked) {
      results.push(verdict.ok ? await runIsolated(conn, sql) : verdict);
    }
    return results;
  });
}
