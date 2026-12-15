import { type ReservedSQL, SQL } from "bun";
import type { CanonicalRow, CanonicalValue } from "../../types/canonical.ts";
import type { DbId } from "../../types/ids.ts";
import type { Result } from "../../types/result.ts";
import type { SchemaCatalog } from "../../types/schema.ts";
import type { SqlAstInfo } from "../../types/sql-ast.ts";
import type { DbError, ExecCaps, QueryResult } from "../../types/dialect.ts";
import {
  type ByteGuard,
  fetchCapBytes,
  guardedCursorSql,
  MAX_ROW_COLUMNS,
  newByteGuard,
  passedCap,
} from "./byte-guard.ts";
import {
  CATALOG_PARAMS,
  CATALOG_SQL,
  decodeCatalog,
  renderTable,
  withValueLists,
} from "./catalog.ts";
import { parseAndValidateSelect } from "./parser.ts";
import { FROM_WIRE_TEXT, kindForOid, wireCell, wireReader } from "./wire-values.ts";

export type DbResult<T> = Promise<Result<T, DbError>>;

const POOL_IDLE_TIMEOUT_S = 30;
const CONNECT_TIMEOUT_S = 10;
const NANOS_PER_MS = 1_000_000;
const CURSOR_NAME = "bench_rows";
const QUERY_CANCELED = "57014";
const utf8 = new TextDecoder();
// The first FETCH shows how wide rows are. Each later one asks for only as many rows as fit in what
// is left of the byte cap at the widest width so far; the byte guard handles rows wider than that.
export const FIRST_FETCH_ROWS = 8;
const MAX_FETCH_ROWS = 1_000;
const SESSION_SETTINGS = {
  TimeZone: "UTC",
  DateStyle: "ISO, MDY",
  IntervalStyle: "postgres",
  extra_float_digits: "1",
  bytea_output: "hex",
};

// Prefixes are matched in order, so specific SQLSTATEs precede their class. "fault" means the
// connection or server failed, which is not an answer about the query.
const SQLSTATE_KINDS: readonly (readonly [string, DbError["kind"] | "fault"])[] = [
  [QUERY_CANCELED, "timeout"],
  ["25006", "rejected"],
  ["42501", "rejected"],
  ["42601", "syntax"],
  ["42P01", "catalog"],
  ["42703", "catalog"],
  ["42883", "catalog"],
  ["42704", "catalog"],
  ["42702", "catalog"],
  ["3D000", "catalog"],
  ["3F000", "catalog"],
  ["42", "syntax"],
  ["08", "fault"],
  ["57P", "fault"],
  ["58", "fault"],
];
// FATAL and PANIC end the session, so they are faults whatever their SQLSTATE. A failed login and
// pg_database_size('nope') both raise 3D000, the first at FATAL and the second at ERROR.
const SESSION_ENDING_SEVERITIES = new Set(["FATAL", "PANIC"]);

export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
}

export function roleOf(url: string): string {
  return decodeURIComponent(new URL(url).username);
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

// prepare: false keeps every column in text format. Prepared statements switch timestamptz to
// binary, and Bun turns that into a millisecond Date.
export function openPool(url: string, settings: Readonly<Record<string, string>> = {}): SQL {
  return new SQL({
    url,
    // Bun opens every connection of a pool at once; sessions.ts opens more pools when callers overlap.
    max: 1,
    idleTimeout: POOL_IDLE_TIMEOUT_S,
    connectionTimeout: CONNECT_TIMEOUT_S,
    prepare: false,
    connection: { ...SESSION_SETTINGS, ...settings },
  });
}

export function elapsedMs(startNs: number): number {
  return (Bun.nanoseconds() - startNs) / NANOS_PER_MS;
}

export function toDbError(error: unknown): DbError {
  const statementScoped =
    error instanceof SQL.PostgresError && !SESSION_ENDING_SEVERITIES.has(error.severity ?? "");
  if (statementScoped && error.errno !== undefined) {
    const sqlState = error.errno;
    const kind = SQLSTATE_KINDS.find(([prefix]) => sqlState.startsWith(prefix))?.[1] ?? "runtime";
    if (kind !== "fault") return { kind, message: error.message };
  }
  throw new Error("PostgreSQL failed outside the query", { cause: error });
}

// statement_timeout can fire after a statement's last check for a cancel, and the cancel then
// lands on the next statement. A rollback still works in the aborted transaction, so retry once.
export async function rollBack(
  conn: SQL,
  statement: "ROLLBACK" | `ROLLBACK TO SAVEPOINT ${string}`,
): Promise<void> {
  try {
    await conn.unsafe(statement);
  } catch (error) {
    if (!(error instanceof SQL.PostgresError && error.errno === QUERY_CANCELED)) throw error;
    await conn.unsafe(statement);
  }
}

export async function inTransaction<T>(
  pool: SQL,
  mode: "READ ONLY" | "READ WRITE",
  timeoutMs: number,
  work: (conn: ReservedSQL) => Promise<T>,
): DbResult<T> {
  const conn = await pool.reserve();
  try {
    await conn.unsafe(`BEGIN ${mode}`);
    // A cursor plans for its first 10% of rows unless cursor_tuple_fraction is 1.
    await conn.unsafe(
      "SELECT set_config('statement_timeout', $1, true), set_config('cursor_tuple_fraction', '1', true)",
      [String(Math.max(1, Math.ceil(timeoutMs)))],
    );
    return { ok: true, value: await work(conn) };
  } catch (error) {
    return { ok: false, error: toDbError(error) };
  } finally {
    // A failed rollback must not replace the first error. It leaves the transaction open, and Bun
    // closes a connection released inside a transaction rather than pool it.
    await rollBack(conn, "ROLLBACK").catch(() => undefined);
    await conn.release();
  }
}

// A failed byte guard ends the FETCH and the transaction, so null means the read is over the cap.
// PostgreSQL sends a FETCH's rows only once the FETCH succeeds, so a failed one sends none.
async function fetchBatch(conn: SQL, guard: ByteGuard, batchRows: number, settings: string[]) {
  await conn.unsafe(
    "SELECT set_config('statement_timeout', $1, true), set_config($2, '0', true), set_config($3, $4, true)",
    settings,
  );
  return conn
    .unsafe<unknown[][]>(`FETCH FORWARD ${batchRows} FROM ${CURSOR_NAME}`)
    .raw()
    .catch((error: unknown) => {
      if (passedCap(error, guard)) return null;
      throw error;
    });
}

// .raw() keeps duplicate names, exact digits, and microseconds that .values() would lose.
// statement_timeout bounds one FETCH, so each FETCH gets only what is left of the read's budget.
export async function fetchCapped(conn: SQL, sql: string, caps: ExecCaps): DbResult<QueryResult> {
  const startNs = Bun.nanoseconds();
  const guard = newByteGuard();
  await conn.unsafe(await guardedCursorSql(CURSOR_NAME, sql, guard));
  const rows: CanonicalRow[] = [];
  let columns: QueryResult["table"]["columns"] = [];
  const done = (truncated: boolean): Result<QueryResult, DbError> => ({
    ok: true,
    value: { table: { columns, rows }, truncated, execMs: elapsedMs(startNs) },
  });
  let [bytes, widestRowBytes, batchRows, columnCount] = [0, 1, FIRST_FETCH_ROWS, MAX_ROW_COLUMNS];
  for (;;) {
    const remainingMs = caps.timeoutMs - elapsedMs(startNs);
    if (remainingMs <= 0) {
      const message = `Reading the result ran past its ${caps.timeoutMs} ms budget.`;
      return { ok: false, error: { kind: "timeout", message } };
    }
    // A FETCH that passes holds at most twice the room left plus 2 + 3 * columns bytes a row.
    const capBytes = fetchCapBytes(caps.maxBytes - bytes, batchRows, columnCount);
    const settings = [String(Math.ceil(remainingMs)), guard.usedSetting, guard.capSetting];
    const batch = await fetchBatch(conn, guard, batchRows, [...settings, String(capBytes)]);
    if (batch === null) return done(true);
    columns = (batch.columns ?? []).map((c) => ({ name: c.name, kind: kindForOid(c.type) }));
    const readers = (batch.columns ?? []).map((c) => wireReader(c.type));
    columnCount = columns.length;
    for (const wireRow of batch) {
      const cells = wireRow.map(wireCell);
      const rowBytes = cells.reduce((sum, cell) => sum + (cell?.byteLength ?? 0), 0);
      [bytes, widestRowBytes] = [bytes + rowBytes, Math.max(widestRowBytes, rowBytes)];
      if (rows.length >= caps.maxRows || bytes > caps.maxBytes) return done(true);
      rows.push(
        cells.map((cell, i): CanonicalValue => {
          if (cell === null) return { kind: "null" };
          return (readers[i] ?? FROM_WIRE_TEXT.text)(utf8.decode(cell));
        }),
      );
    }
    if (batch.length < batchRows) return done(false);
    const roomRows = Math.floor((caps.maxBytes - bytes) / widestRowBytes);
    batchRows = Math.max(1, Math.min(MAX_FETCH_ROWS, caps.maxRows - rows.length + 1, roomRows));
  }
}

export async function validateSelect(sql: string): DbResult<SqlAstInfo> {
  const verdict = await parseAndValidateSelect(sql);
  if (verdict.ok) return verdict;
  const kind = verdict.error.reason === "syntax" ? "syntax" : "rejected";
  return { ok: false, error: { kind, message: verdict.error.message } };
}

// Unparameterized text goes over the simple query protocol, which runs every statement in it,
// so a second statement could COMMIT out of the read-only transaction.
export async function inReadOnlyQuery<T>(
  pool: SQL,
  sql: string,
  timeoutMs: number,
  work: (conn: ReservedSQL) => Promise<T>,
): DbResult<T> {
  const checked = await validateSelect(sql);
  if (!checked.ok) return checked;
  return inTransaction(pool, "READ ONLY", timeoutMs, work);
}

export async function executeReadOnly(
  pool: SQL,
  sql: string,
  caps: ExecCaps,
): DbResult<QueryResult> {
  const read = await inReadOnlyQuery(pool, sql, caps.timeoutMs, (conn) =>
    fetchCapped(conn, sql, caps),
  );
  return read.ok ? read.value : read;
}

export async function introspectSchema(pool: SQL, dbId: DbId): Promise<SchemaCatalog> {
  const result = await pool.unsafe<unknown[][]>(CATALOG_SQL, CATALOG_PARAMS).values();
  const decoded = decodeCatalog(result[0]?.[0]);
  const lists = await Promise.all(
    decoded.valueLists.map(
      async ({ sql }) => (await pool.unsafe<unknown[][]>(sql).values())[0]?.[0],
    ),
  );
  const { keywords } = decoded;
  const tables = withValueLists(decoded.tables, decoded.valueLists, lists);
  const ident = (name: string): string =>
    /^[a-z_][a-z0-9_$]*$/.test(name) && !keywords.has(name) ? name : quoteIdent(name);
  return { dbId, ddl: tables.map((table) => renderTable(table, ident)).join("\n\n"), tables };
}
