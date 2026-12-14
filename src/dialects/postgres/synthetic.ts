import { SQL } from "bun";
import type { CanonicalRow, CanonicalTable } from "../../types/canonical.ts";
import type { Result } from "../../types/result.ts";
import type { SyntheticInstance, SyntheticTable, TableSchema } from "../../types/schema.ts";
import type { DbError } from "../../types/dialect.ts";
import { cellText } from "./cells.ts";
import { type ResolvedTypes, resolveColumnTypes } from "./column-types.ts";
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
import { ruleStatements } from "./rules.ts";
import { type PgTypes, sampleText, seedOf } from "./samples.ts";

type TableResult = Result<CanonicalTable, DbError>;

const SYNTHETIC_CAPS = { maxRows: 10_000, maxBytes: 16 * 1024 * 1024 };
const SAVEPOINT = "bench_query";
const TABLE_SAVEPOINT = "bench_table";
const ROW_SAVEPOINT = "bench_row";
const INTEGRITY_VIOLATION_CLASS = "23";
// A plan can decide whether a query fails, so the verdict must not follow what the server, the
// database or the role sets. Every planner setting takes its built-in value, with three fixed.
const PIN_PLANNER_SQL = `SELECT pg_catalog.set_config(name, boot_val, true) FROM pg_catalog.pg_settings
  WHERE category LIKE 'Query Tuning%' OR name IN ('work_mem', 'hash_mem_multiplier');
SELECT pg_catalog.set_config('max_parallel_workers_per_gather', '0', true),
  pg_catalog.set_config('jit', 'off', true), pg_catalog.set_config('cursor_tuple_fraction', '1', true)`;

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

// Each cell arrives as text beside a sample of its column's type. A cell that is no value of the
// type gives way to the sample, and where neither fits the column takes NULL.
function insertSql(table: TableSchema): string {
  const cells = table.columns.map(({ sqlType }, at) => {
    const fits = (text: string): string =>
      `WHEN pg_catalog.pg_input_is_valid(${text}, $2::json->>${at}) THEN (${text})::${sqlType}`;
    return `CASE ${fits(`r.cells->>${2 * at}`)} ${fits(`r.cells->>${2 * at + 1}`)} END`;
  });
  const columns = table.columns.map((column) => quoteIdent(column.name)).join(", ");
  return `INSERT INTO ${nameOf(table)} (${columns}) SELECT ${cells.join(", ")}
    FROM pg_catalog.json_array_elements($1::json) WITH ORDINALITY AS r (cells, at) ORDER BY r.at`;
}

function insertParams(
  table: TableSchema,
  types: PgTypes,
  rows: readonly CanonicalRow[],
): [cells: string, columnTypes: string] {
  const columnTypes = table.columns.map((column) => column.sqlType);
  const cells = rows.map((row) =>
    row.flatMap((value, at) => {
      const given = cellText(value);
      const sample =
        given === null ? null : sampleText(types, columnTypes[at] ?? "", seedOf(given));
      return [given, sample];
    }),
  );
  return [JSON.stringify(cells), JSON.stringify(columnTypes)];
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

// One round trip builds every table and its rules. A statement that fails ends the batch.
async function createTables(conn: SQL, instance: SyntheticInstance): Promise<void> {
  const statements = instance.flatMap(({ table }) => [
    createTableSql(table),
    ...ruleStatements(nameOf(table), table.ruleSql),
  ]);
  if (statements.length > 0) await conn.unsafe(statements.join(";\n"));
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
async function insertRows(conn: SQL, types: PgTypes, synthetic: SyntheticTable): Promise<boolean> {
  const { table, rows } = synthetic;
  const insert = (subset: readonly CanonicalRow[]): Promise<unknown> =>
    conn.unsafe(insertSql(table), insertParams(table, types, subset));
  const inserted = async (savepoint: string, subset: readonly CanonicalRow[]): Promise<boolean> => {
    await conn.unsafe(`SAVEPOINT ${savepoint}`);
    try {
      await insert(subset);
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
  if (survivors.length > 0) await insert(survivors);
  return false;
}

// Leaving a row out can orphan the rows that point at it. Once a table has lost a row, each
// foreign key into it is declared, so those rows break a rule and are left out too.
async function loadRows(conn: SQL, { instance, types }: ResolvedTypes): Promise<void> {
  for (const synthetic of instance) {
    const complete = await insertRows(conn, types, synthetic);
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
      const resolved = await resolveColumnTypes(conn, instance);
      if (!resolved.ok) return resolved;
      await createTables(conn, resolved.value.instance);
      await loadRows(conn, resolved.value);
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
