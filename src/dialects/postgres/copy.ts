import { type ReservedSQL, SQL } from "bun";
import type { DbError, DbId, Result } from "../../types.ts";
import { type DbResult, quoteIdent, toDbError, withDatabase } from "./driver.ts";

export interface CopyTarget {
  readonly adminUrl: string;
  readonly readOnlyUrl: string;
  readonly readOnlyRole: string;
}

// What a query can name besides tables. path lists the schemas searchPath resolves to.
interface Environment {
  readonly owner: string;
  readonly searchPath: string;
  readonly path: readonly string[];
  readonly schemas: readonly string[];
  readonly definitions: readonly string[];
}

interface SyntheticCopy {
  readonly database: string;
  readonly environment: Environment;
}

const COPY_PREFIX = "bench_synth_";
const MARK = "sqlbench synthetic copy";
const UNFINISHED_MARK = `${MARK}, unfinished`;
const MAX_IDENTIFIER_BYTES = 63;
const SESSION_IDLE_TIMEOUT_S = 30;
const SESSION_CONNECT_TIMEOUT_S = 10;
const BUILD_STATEMENT_TIMEOUT_MS = 60_000;
const DEFINITION_SAVEPOINT = "bench_definition";
const MAX_IDLE_SESSIONS = 4;
// The driver reads result text in this format, whatever the role or the database sets.
const WIRE_SETTINGS = {
  TimeZone: "UTC",
  DateStyle: "ISO, MDY",
  IntervalStyle: "postgres",
  extra_float_digits: "1",
  bytea_output: "hex",
};
const USER_SCHEMA = "n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'";
const NOT_FROM_EXTENSION = (catalog: string, oid: string): string =>
  `NOT EXISTS (SELECT FROM pg_depend x WHERE x.classid = '${catalog}'::regclass AND x.objid = ${oid} AND x.deptype = 'e')`;

const SETTING_SQL = `SELECT (SELECT r.rolname FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
    WHERE d.datname = current_database()),
  current_setting('search_path'), to_json(current_schemas(false)),
  (SELECT json_agg(n.nspname ORDER BY n.nspname) FROM pg_namespace n WHERE ${USER_SCHEMA})`;

// Each schema, extension, enum, domain, composite, range and function as the statement that makes
// it. The caller sets search_path to pg_catalog first, so every other name comes out qualified.
const DEFINITIONS_SQL = `SELECT coalesce(json_agg(d.sql ORDER BY d.step, d.oid), '[]') FROM (
  SELECT 0 AS step, n.oid, format('CREATE SCHEMA %I', n.nspname) AS sql
    FROM pg_namespace n WHERE ${USER_SCHEMA} AND n.nspname <> 'public'
  UNION ALL
  SELECT 1, e.oid, format('CREATE EXTENSION %I SCHEMA %I VERSION %L', e.extname, n.nspname, e.extversion)
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname <> 'plpgsql'
  UNION ALL
  SELECT 2, t.oid, CASE t.typtype
    WHEN 'e' THEN format('CREATE TYPE %s AS ENUM (%s)', format_type(t.oid, NULL),
      (SELECT string_agg(quote_literal(l.enumlabel), ', ' ORDER BY l.enumsortorder)
        FROM pg_enum l WHERE l.enumtypid = t.oid))
    WHEN 'd' THEN format('CREATE DOMAIN %s AS %s%s%s%s', format_type(t.oid, NULL),
      format_type(t.typbasetype, t.typtypmod), ' DEFAULT ' || t.typdefault,
      CASE WHEN t.typnotnull THEN ' NOT NULL' END,
      (SELECT string_agg(format(' CONSTRAINT %I %s', k.conname, pg_get_constraintdef(k.oid)), ''
        ORDER BY k.conname) FROM pg_constraint k WHERE k.contypid = t.oid))
    WHEN 'c' THEN format('CREATE TYPE %s AS (%s)', format_type(t.oid, NULL),
      (SELECT string_agg(format('%I %s', a.attname, format_type(a.atttypid, a.atttypmod)), ', '
        ORDER BY a.attnum) FROM pg_attribute a
        WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped))
    ELSE (SELECT format('CREATE TYPE %s AS RANGE (subtype = %s, multirange_type_name = %s)',
        format_type(t.oid, NULL), format_type(r.rngsubtype, NULL), format_type(r.rngmultitypid, NULL))
      FROM pg_range r WHERE r.rngtypid = t.oid) END
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE ${USER_SCHEMA} AND ${NOT_FROM_EXTENSION("pg_type", "t.oid")} AND (t.typtype IN ('e', 'd', 'r')
      OR t.typtype = 'c' AND (SELECT c.relkind FROM pg_class c WHERE c.oid = t.typrelid) = 'c')
  UNION ALL
  SELECT 2, p.oid, pg_get_functiondef(p.oid)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE ${USER_SCHEMA} AND ${NOT_FROM_EXTENSION("pg_proc", "p.oid")} AND p.prokind IN ('f', 'p')) d`;

// Bun opens every connection of a pool at once, and these sessions use one at a time.
function openSession(url: string, settings: Readonly<Record<string, string>> = {}): SQL {
  return new SQL({
    url,
    max: 1,
    idleTimeout: SESSION_IDLE_TIMEOUT_S,
    connectionTimeout: SESSION_CONNECT_TIMEOUT_S,
    prepare: false,
    connection: { ...WIRE_SETTINGS, ...settings },
  });
}

async function inSession<T>(url: string, work: (conn: ReservedSQL) => Promise<T>): Promise<T> {
  await using session = openSession(url, { statement_timeout: String(BUILD_STATEMENT_TIMEOUT_MS) });
  const conn = await session.reserve();
  try {
    return await work(conn);
  } finally {
    await conn.release();
  }
}

const isStrings = (raw: unknown): raw is string[] =>
  Array.isArray(raw) && raw.every((item) => typeof item === "string");

function strings(raw: unknown): string[] {
  if (isStrings(raw)) return raw;
  throw new Error(
    `The environment query returned ${JSON.stringify(raw)} where names were expected`,
  );
}

// The read-only role reads the source, so the copy holds nothing that role could not see.
async function readEnvironment(sourceUrl: string): Promise<Environment> {
  const read = `BEGIN READ ONLY; ${SETTING_SQL}; SET LOCAL search_path TO pg_catalog; ${DEFINITIONS_SQL}; ROLLBACK`;
  const results = await inSession(sourceUrl, (conn) => conn.unsafe<unknown[][][]>(read).values());
  const [owner, searchPath, path, schemas] = results[1]?.[0] ?? [];
  if (typeof owner !== "string" || typeof searchPath !== "string") {
    throw new Error(`The environment query returned owner ${String(owner)}`);
  }
  const definitions = strings(results[3]?.[0]?.[0]);
  return { owner, searchPath, path: strings(path), schemas: strings(schemas), definitions };
}

async function defined(conn: SQL, definition: string): Promise<boolean> {
  await conn.unsafe(`SAVEPOINT ${DEFINITION_SAVEPOINT}`);
  try {
    await conn.unsafe(definition);
    return true;
  } catch (error) {
    if (!(error instanceof SQL.PostgresError)) throw error;
    await conn.unsafe(`ROLLBACK TO SAVEPOINT ${DEFINITION_SAVEPOINT}`);
    return false;
  }
}

// A definition can need one that comes later, so passes repeat until one makes no progress.
// What still fails stays out of the copy, and a query that names it fails there by name.
async function replay(conn: SQL, definitions: readonly string[]): Promise<void> {
  await conn.unsafe(
    "BEGIN READ WRITE; SET LOCAL check_function_bodies = off; SET LOCAL search_path TO pg_catalog",
  );
  let pending = definitions;
  for (;;) {
    const failed: string[] = [];
    for (const definition of pending) {
      if (!(await defined(conn, definition))) failed.push(definition);
    }
    if (failed.length === 0 || failed.length === pending.length) break;
    pending = failed;
  }
  await conn.unsafe("COMMIT");
}

interface BuildScript {
  readonly create: readonly string[];
  readonly open: readonly string[];
  readonly definitions: readonly string[];
  readonly handOver: readonly string[];
}

// The read-only role makes every object, so no text from the source runs as a superuser. The
// admin then hands them to the source's owner and leaves the role the right to add tables.
function buildScript(database: string, environment: Environment, role: string): BuildScript {
  const [db, owner, reader] = [database, environment.owner, role].map(quoteIdent);
  const grant = (schema: string): string =>
    `GRANT USAGE, CREATE ON SCHEMA ${quoteIdent(schema)} TO ${reader}`;
  return {
    create: [
      `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`,
      `CREATE DATABASE ${db} OWNER ${owner} TEMPLATE template1`,
      `COMMENT ON DATABASE ${db} IS '${UNFINISHED_MARK}'`,
      `REVOKE ALL ON DATABASE ${db} FROM PUBLIC`,
      `GRANT CONNECT, CREATE ON DATABASE ${db} TO ${reader}`,
    ],
    open: [grant("public")],
    definitions: environment.definitions,
    handOver: [`REASSIGN OWNED BY ${reader} TO ${owner}`, ...environment.schemas.map(grant)],
  };
}

async function build(target: CopyTarget, database: string, script: BuildScript): Promise<void> {
  const run = (statements: readonly string[]) => async (conn: SQL) => {
    for (const statement of statements) await conn.unsafe(statement);
  };
  const copyAsAdmin = withDatabase(target.adminUrl, database);
  await inSession(copyAsAdmin, run(script.open));
  if (script.definitions.length === 0) return;
  await inSession(withDatabase(target.readOnlyUrl, database), (conn) =>
    replay(conn, script.definitions),
  );
  await inSession(copyAsAdmin, run(script.handOver));
}

// A database without the mark is not this module's to drop. The session lock lets one process
// build at a time, and the finished mark goes on last, so a build that died halfway runs again.
async function converge(
  target: CopyTarget,
  database: string,
  script: BuildScript,
): Promise<Result<void, DbError>> {
  const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify(script)).digest("hex");
  const mark = `${MARK} ${digest}`;
  return inSession(target.adminUrl, async (conn): Promise<Result<void, DbError>> => {
    await conn.unsafe("SELECT pg_advisory_lock(hashtextextended($1, 0))", [database]);
    const found = await conn
      .unsafe<unknown[][]>(
        "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = $1",
        [database],
      )
      .values();
    const [existing] = found;
    const comment = existing?.[0];
    if (comment === mark) return { ok: true, value: undefined };
    if (existing !== undefined && !(typeof comment === "string" && comment.startsWith(MARK))) {
      const message = `Database ${database} exists and is not a synthetic copy. Drop or rename it.`;
      return { ok: false, error: { kind: "rejected", message } };
    }
    for (const statement of script.create) await conn.unsafe(statement);
    await build(target, database, script);
    await conn.unsafe(`COMMENT ON DATABASE ${quoteIdent(database)} IS '${mark}'`);
    return { ok: true, value: undefined };
  });
}

// Converges on a database that holds the source's schemas, types and functions under the source's
// owner, and no table. The mark is a hash of the whole build, so a changed source builds anew.
async function ensureCopy(target: CopyTarget, source: DbId): DbResult<SyntheticCopy> {
  const database = `${COPY_PREFIX}${source}`;
  if (Buffer.byteLength(database) > MAX_IDENTIFIER_BYTES) {
    const message = `Copy name ${database} is longer than ${MAX_IDENTIFIER_BYTES} bytes.`;
    return { ok: false, error: { kind: "rejected", message } };
  }
  try {
    const environment = await readEnvironment(withDatabase(target.readOnlyUrl, source));
    const script = buildScript(database, environment, target.readOnlyRole);
    const converged = await converge(target, database, script);
    return converged.ok ? { ok: true, value: { database, environment } } : converged;
  } catch (error) {
    return { ok: false, error: toDbError(error) };
  }
}

// Each evaluation rolls its tables back, which leaves dead catalog rows that autovacuum, off on
// the benchmark server, never clears.
async function vacuumCopy(adminUrl: string, database: string): Promise<void> {
  await inSession(withDatabase(adminUrl, database), (conn) => conn.unsafe("VACUUM"));
}

export interface CopySession extends SyntheticCopy {
  readonly client: SQL;
}

export interface Copies {
  use<T>(source: DbId, work: (session: CopySession) => Promise<T>): DbResult<T>;
  close(): Promise<void>;
}

// Each source is converged once. An evaluation takes an idle session of its copy or opens one, and
// only the last few idle ones stay open, so a run over many databases holds few connections.
export function openCopies(target: CopyTarget): Copies {
  const ensured = new Map<DbId, DbResult<SyntheticCopy>>();
  const sessions: { readonly database: string; readonly client: SQL; busy: boolean }[] = [];
  const trim = async (): Promise<void> => {
    for (;;) {
      const idle = sessions.filter((session) => !session.busy);
      const [oldest] = idle;
      if (oldest === undefined || idle.length <= MAX_IDLE_SESSIONS) return;
      sessions.splice(sessions.indexOf(oldest), 1);
      await oldest.client.close();
    }
  };
  return {
    use: async (source, work) => {
      const pending = ensured.get(source) ?? ensureCopy(target, source);
      ensured.set(source, pending);
      const copy = await pending;
      if (!copy.ok) return copy;
      const { database } = copy.value;
      const idle = sessions.find((open) => open.database === database && !open.busy);
      const url = withDatabase(target.readOnlyUrl, database);
      const session = idle ?? { database, client: openSession(url), busy: false };
      if (idle !== undefined) sessions.splice(sessions.indexOf(idle), 1);
      sessions.push(session);
      session.busy = true;
      try {
        return { ok: true, value: await work({ ...copy.value, client: session.client }) };
      } finally {
        session.busy = false;
        await trim();
      }
    },
    close: async () => {
      for (const { client } of sessions.splice(0)) await client.close();
      for (const settled of await Promise.allSettled(ensured.values())) {
        if (settled.status !== "fulfilled" || !settled.value.ok) continue;
        await vacuumCopy(target.adminUrl, settled.value.value.database);
      }
      ensured.clear();
    },
  };
}
