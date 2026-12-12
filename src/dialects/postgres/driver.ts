import { type ReservedSQL, SQL } from "bun";
import type {
  CanonicalRow,
  CanonicalValue,
  ColumnSchema,
  DbError,
  DbId,
  ExecCaps,
  ForeignKey,
  QueryResult,
  Result,
  SchemaCatalog,
  SqlAstInfo,
  TableSchema,
} from "../../types.ts";
import { canonicalInterval } from "./interval.ts";
import { field, isList, isRecord, parseAndValidateSelect } from "./parser.ts";
import { TABLE_RULES_SQL } from "./rules.ts";

type CanonicalKind = CanonicalValue["kind"];
export type DbResult<T> = Promise<Result<T, DbError>>;

const POOL_MAX_CONNECTIONS = 4;
const POOL_IDLE_TIMEOUT_S = 30;
const CONNECT_TIMEOUT_S = 10;
const NANOS_PER_MS = 1_000_000;
const MAX_ENUM_VALUES = 20;
const MIN_ENUM_COVERAGE_FRACTION = 0.999;
const CURSOR_NAME = "bench_rows";
const QUERY_CANCELED = "57014";
const INTERVAL_OID = 1186;
// The host reads at most one batch past the byte cap before it stops.
export const FETCH_BATCH_ROWS = 8;
const SESSION_SETTINGS = {
  TimeZone: "UTC",
  DateStyle: "ISO, MDY",
  IntervalStyle: "postgres",
  extra_float_digits: "1",
  bytea_output: "hex",
};

const KIND_BY_OID = new Map<number, CanonicalKind>([
  [16, "bool"],
  [17, "bytes"],
  [20, "int"],
  [21, "int"],
  [23, "int"],
  [26, "int"],
  [114, "json"],
  [700, "float"],
  [701, "float"],
  [1082, "date"],
  [1114, "timestamp_utc"],
  [1184, "timestamp_utc"],
  [1700, "decimal"],
  [3802, "json"],
]);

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
  ["3F000", "catalog"],
  ["42", "syntax"],
  ["08", "fault"],
  ["28", "fault"],
  ["3D", "fault"],
  ["53", "fault"],
  ["57P", "fault"],
  ["58", "fault"],
];

const TIMESTAMP_RE =
  /^(\d{4,})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?(?:([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?)?( BC)?$/;
const SECONDS_PER_DAY = 86_400;
const MICROS_PER_SECOND = 1_000_000n;
const utf8 = new TextDecoder();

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
    max: POOL_MAX_CONNECTIONS,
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
  if (error instanceof SQL.PostgresError && error.errno !== undefined) {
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
    await rollBack(conn, "ROLLBACK");
    await conn.release();
  }
}

function kindForOid(oid: number): CanonicalKind {
  return KIND_BY_OID.get(oid) ?? "text";
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * ((month + 9) % 12) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

function timestampValue(text: string): CanonicalValue {
  const match = TIMESTAMP_RE.exec(text);
  if (match === null) return { kind: "text", value: text };
  const [, year, month, day, hour, minute, second, fraction = "", sign, offH, offM, offS, bc] =
    match;
  const fullYear = bc === undefined ? Number(year) : 1 - Number(year);
  const offset =
    (Number(offH ?? 0) * 3600 + Number(offM ?? 0) * 60 + Number(offS ?? 0)) *
    (sign === "-" ? -1 : 1);
  const seconds =
    daysFromCivil(fullYear, Number(month), Number(day)) * SECONDS_PER_DAY +
    Number(hour) * 3600 +
    Number(minute) * 60 +
    Number(second) -
    offset;
  const micros = BigInt(seconds) * MICROS_PER_SECOND + BigInt(fraction.padEnd(6, "0"));
  return { kind: "timestamp_utc", value: micros.toString() };
}

function sortedJson(value: unknown): unknown {
  if (isList(value)) return value.map(sortedJson);
  if (!isRecord(value)) return value;
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : 1));
  return Object.fromEntries(keys.map((key) => [key, sortedJson(value[key])]));
}

function decimalValue(text: string): CanonicalValue {
  // numeric NaN and Infinity have no exact decimal form.
  if (!/^-?\d/.test(text)) return { kind: "float", value: Number(text) };
  return { kind: "decimal", value: text.includes(".") ? text.replace(/\.?0+$/, "") : text };
}

const FROM_WIRE_TEXT: { readonly [K in CanonicalKind]: (text: string) => CanonicalValue } = {
  null: () => ({ kind: "null" }),
  bool: (text) => ({ kind: "bool", value: text === "t" }),
  int: (text) => ({ kind: "int", value: text }),
  decimal: decimalValue,
  float: (text) => ({ kind: "float", value: Number(text) }),
  text: (text) => ({ kind: "text", value: text }),
  bytes: (text) => ({ kind: "bytes", value: text.slice(2) }),
  date: (text) => ({ kind: "date", value: text }),
  timestamp_utc: timestampValue,
  json: (text) => ({ kind: "json", value: JSON.stringify(sortedJson(JSON.parse(text))) }),
};

// One interval span has many spellings, so its text is not a value until it is canonical.
function wireReader(oid: number): (text: string) => CanonicalValue {
  if (oid === INTERVAL_OID) return (text) => ({ kind: "text", value: canonicalInterval(text) });
  return FROM_WIRE_TEXT[kindForOid(oid)];
}

function wireCell(cell: unknown): Uint8Array | null {
  if (cell === null || cell instanceof Uint8Array) return cell;
  throw new Error(`Bun.SQL .raw() returned a ${typeof cell} cell instead of bytes`);
}

// .raw() keeps duplicate names, exact digits, and microseconds that .values() would lose.
// statement_timeout bounds one FETCH, so each FETCH gets only what is left of the read's budget.
export async function fetchCapped(conn: SQL, sql: string, caps: ExecCaps): DbResult<QueryResult> {
  const startNs = Bun.nanoseconds();
  await conn.unsafe(`DECLARE ${CURSOR_NAME} NO SCROLL CURSOR FOR ${sql}`);
  const rows: CanonicalRow[] = [];
  let bytes = 0;
  for (;;) {
    const remainingMs = caps.timeoutMs - elapsedMs(startNs);
    if (remainingMs <= 0) {
      const message = `Reading the result ran past its ${caps.timeoutMs} ms budget.`;
      return { ok: false, error: { kind: "timeout", message } };
    }
    await conn.unsafe("SELECT set_config('statement_timeout', $1, true)", [
      String(Math.ceil(remainingMs)),
    ]);
    const batch = await conn
      .unsafe<unknown[][]>(`FETCH FORWARD ${FETCH_BATCH_ROWS} FROM ${CURSOR_NAME}`)
      .raw();
    const columns = (batch.columns ?? []).map((c) => ({ name: c.name, kind: kindForOid(c.type) }));
    const readers = (batch.columns ?? []).map((c) => wireReader(c.type));
    const done = (truncated: boolean): Result<QueryResult, DbError> => ({
      ok: true,
      value: { table: { columns, rows }, truncated, execMs: elapsedMs(startNs) },
    });
    for (const wireRow of batch) {
      const cells = wireRow.map(wireCell);
      bytes += cells.reduce((sum, cell) => sum + (cell?.byteLength ?? 0), 0);
      if (rows.length >= caps.maxRows || bytes > caps.maxBytes) return done(true);
      rows.push(
        cells.map((cell, i): CanonicalValue => {
          if (cell === null) return { kind: "null" };
          return (readers[i] ?? FROM_WIRE_TEXT.text)(utf8.decode(cell));
        }),
      );
    }
    if (batch.length < FETCH_BATCH_ROWS) return done(false);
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

const CATALOG_SQL = `
SELECT json_build_object(
  'keywords', (SELECT json_agg(word) FROM pg_get_keywords() WHERE catcode <> 'U'),
  'tables', coalesce((SELECT json_agg(json_build_object(
    'schema', n.nspname,
    'name', c.relname,
    'comment', obj_description(c.oid, 'pg_class'),
    'columns', coalesce((SELECT json_agg(json_build_object(
        'name', a.attname,
        'sqlType', format_type(a.atttypid, a.atttypmod),
        'typeOid', CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END,
        'notNull', a.attnotnull,
        'comment', col_description(c.oid, a.attnum),
        'enumValues', CASE
          WHEN t.typtype = 'e' THEN (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder)
            FROM pg_enum e WHERE e.enumtypid = t.oid HAVING count(*) <= $1)
          WHEN t.typcategory = 'S' THEN (SELECT json_agg(v ORDER BY v)
            FROM pg_stats s, unnest(s.most_common_vals::text::text[]) v
            WHERE s.schemaname = n.nspname AND s.tablename = c.relname AND s.attname = a.attname
              AND cardinality(s.most_common_vals::text::text[]) <= $1
              AND s.null_frac + (SELECT sum(f) FROM unnest(s.most_common_freqs) f) >= $2)
        END) ORDER BY a.attnum)
      FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]'),
    'primaryKey', coalesce((SELECT json_agg(a.attname ORDER BY k.ord)
      FROM pg_constraint p, unnest(p.conkey) WITH ORDINALITY k(num, ord), pg_attribute a
      WHERE p.conrelid = c.oid AND p.contype = 'p' AND a.attrelid = c.oid AND a.attnum = k.num), '[]'),
    'foreignKeys', coalesce((SELECT json_agg(json_build_object(
        'columns', (SELECT json_agg(a.attname ORDER BY k.ord)
          FROM unnest(f.conkey) WITH ORDINALITY k(num, ord)
          JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = k.num),
        'refSchema', rn.nspname,
        'refTable', rc.relname,
        'refColumns', (SELECT json_agg(a.attname ORDER BY k.ord)
          FROM unnest(f.confkey) WITH ORDINALITY k(num, ord)
          JOIN pg_attribute a ON a.attrelid = f.confrelid AND a.attnum = k.num)
      ) ORDER BY f.conname)
      FROM pg_constraint f JOIN pg_class rc ON rc.oid = f.confrelid
      JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE f.conrelid = c.oid AND f.contype = 'f'), '[]'),
    'ruleSql', coalesce(${TABLE_RULES_SQL}, '[]')
  ) ORDER BY n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
    AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
    AND has_table_privilege(c.oid, 'SELECT')), '[]'))`;

function expectValue<T>(value: unknown, guard: (raw: unknown) => raw is T, what: string): T {
  if (guard(value)) return value;
  throw new Error(`Catalog query returned ${JSON.stringify(value)} where ${what} was expected`);
}

const isString = (raw: unknown): raw is string => typeof raw === "string";
const asString = (raw: unknown): string => expectValue(raw, isString, "a string");
const asNullableString = (raw: unknown): string | null => (raw === null ? null : asString(raw));
const asList = (raw: unknown): readonly unknown[] => expectValue(raw, isList, "an array");
const asStrings = (raw: unknown): string[] => asList(raw).map(asString);

function decodeColumn(raw: unknown): ColumnSchema {
  const enumValues = field(raw, "enumValues");
  return {
    name: asString(field(raw, "name")),
    sqlType: asString(field(raw, "sqlType")),
    kind: kindForOid(Number(field(raw, "typeOid"))),
    notNull: field(raw, "notNull") === true,
    comment: asNullableString(field(raw, "comment")),
    enumValues: enumValues === null ? null : asStrings(enumValues),
  };
}

function decodeForeignKey(raw: unknown): ForeignKey {
  return {
    columns: asStrings(field(raw, "columns")),
    refSchema: asString(field(raw, "refSchema")),
    refTable: asString(field(raw, "refTable")),
    refColumns: asStrings(field(raw, "refColumns")),
  };
}

function decodeTable(raw: unknown): TableSchema {
  return {
    schema: asString(field(raw, "schema")),
    name: asString(field(raw, "name")),
    comment: asNullableString(field(raw, "comment")),
    columns: asList(field(raw, "columns")).map(decodeColumn),
    primaryKey: asStrings(field(raw, "primaryKey")),
    foreignKeys: asList(field(raw, "foreignKeys")).map(decodeForeignKey),
    ruleSql: asStrings(field(raw, "ruleSql")),
  };
}

const oneLine = (text: string): string => text.replaceAll(/\s+/g, " ").trim();

function columnNote(column: ColumnSchema): string | null {
  const notes = [
    column.comment === null ? null : oneLine(column.comment),
    column.enumValues === null ? null : `values: ${column.enumValues.join(", ")}`,
  ].filter((note) => note !== null);
  return notes.length === 0 ? null : notes.join("; ");
}

function renderTable(table: TableSchema, ident: (name: string) => string): string {
  const names = (columns: readonly string[]): string => columns.map(ident).join(", ");
  const items = [
    ...table.columns.map((c) => ({
      text: `${ident(c.name)} ${c.sqlType}${c.notNull ? " NOT NULL" : ""}`,
      note: columnNote(c),
    })),
    ...(table.primaryKey.length === 0
      ? []
      : [{ text: `PRIMARY KEY (${names(table.primaryKey)})` }]),
    ...table.foreignKeys.map((fk) => ({
      text: `FOREIGN KEY (${names(fk.columns)}) REFERENCES ${ident(fk.refSchema)}.${ident(fk.refTable)} (${names(fk.refColumns)})`,
    })),
  ];
  const lines = items.map((item, i) => {
    const comma = i < items.length - 1 ? "," : "";
    const note = "note" in item && item.note !== null ? ` -- ${item.note}` : "";
    return `  ${item.text}${comma}${note}`;
  });
  const header = table.comment === null ? [] : [`-- ${oneLine(table.comment)}`];
  return [
    ...header,
    `CREATE TABLE ${ident(table.schema)}.${ident(table.name)} (`,
    ...lines,
    ");",
  ].join("\n");
}

export async function introspectSchema(pool: SQL, dbId: DbId): Promise<SchemaCatalog> {
  const result = await pool
    .unsafe<unknown[][]>(CATALOG_SQL, [String(MAX_ENUM_VALUES), String(MIN_ENUM_COVERAGE_FRACTION)])
    .values();
  const catalog = result[0]?.[0];
  const keywords = new Set(asStrings(field(catalog, "keywords")));
  const ident = (name: string): string =>
    /^[a-z_][a-z0-9_$]*$/.test(name) && !keywords.has(name) ? name : quoteIdent(name);
  const tables = asList(field(catalog, "tables")).map(decodeTable);
  return { dbId, ddl: tables.map((table) => renderTable(table, ident)).join("\n\n"), tables };
}
