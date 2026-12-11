import type { SQL } from "bun";
import type { DatabaseAdmin, DbError, DbId, DialectConnectionConfig, Result } from "../../types.ts";
import {
  type DbResult,
  elapsedMs,
  openPool,
  quoteIdent,
  roleOf,
  toDbError,
  withDatabase,
} from "./driver.ts";

interface BuildTarget {
  readonly adminUrl: string;
  readonly readOnlyRole: string;
}

const PSQL_CONNECT_TIMEOUT_S = 10;
const MAX_PSQL_ERROR_CHARS = 2_000;
const DONE: Result<void, DbError> = { ok: true, value: undefined };
const STAT_FUNCTIONS_SQL =
  "SELECT oid::regprocedure::text FROM pg_proc WHERE proname ~ '^pg_stat_get_(activity$|backend_)'";

async function inSession<T>(
  url: string,
  timeoutMs: number,
  work: (session: SQL) => Promise<T>,
): DbResult<T> {
  const session = openPool(url, { statement_timeout: String(timeoutMs) });
  try {
    return { ok: true, value: await work(session) };
  } catch (error) {
    return { ok: false, error: toDbError(error) };
  } finally {
    await session.close();
  }
}

// The password goes through PGPASSWORD so it never shows up in the process list.
async function runPsql(dbUrl: string, scriptPath: string, timeoutMs: number): DbResult<void> {
  const psql = Bun.which("psql");
  if (psql === null) throw new Error("psql is not on PATH; install the PostgreSQL client tools.");
  const url = new URL(dbUrl);
  const password = decodeURIComponent(url.password);
  url.password = "";
  const proc = Bun.spawn(
    [psql, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", url.toString(), "-f", scriptPath],
    {
      env: {
        PGPASSWORD: password,
        PGCONNECT_TIMEOUT: String(PSQL_CONNECT_TIMEOUT_S),
        PGOPTIONS: "-c client_min_messages=warning",
        PGCLIENTENCODING: "UTF8",
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    },
  );
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (proc.signalCode !== null) {
    return {
      ok: false,
      error: { kind: "timeout", message: `psql ${scriptPath} ran past ${timeoutMs} ms.` },
    };
  }
  if (exitCode === 0) return DONE;
  const detail = stderr.trim().slice(-MAX_PSQL_ERROR_CHARS);
  return {
    ok: false,
    error: { kind: "runtime", message: `psql ${scriptPath} exited ${exitCode}: ${detail}` },
  };
}

async function grantReadAccess(session: SQL, role: string): Promise<void> {
  const schemas = await session
    .unsafe<unknown[][]>(
      "SELECT quote_ident(nspname) FROM pg_namespace WHERE nspname <> 'information_schema' AND nspname NOT LIKE 'pg\\_%' ORDER BY 1",
    )
    .values();
  for (const [schema] of schemas) {
    if (typeof schema !== "string")
      throw new Error(`pg_namespace returned schema ${String(schema)}`);
    await session.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await session.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
  }
}

// These functions would show one trial another trial's SQL. template1 revokes them, but a script
// can grant them back, so every build revokes them again and proves the role cannot call them.
async function revokeStatFunctions(session: SQL, roleName: string): DbResult<void> {
  const functions = await session.unsafe<unknown[][]>(STAT_FUNCTIONS_SQL).values();
  for (const [fn] of functions) {
    if (typeof fn !== "string") throw new Error(`pg_proc returned function ${String(fn)}`);
    await session.unsafe(`REVOKE EXECUTE ON FUNCTION ${fn} FROM PUBLIC`);
  }
  const callable = await session
    .unsafe<unknown[][]>(`${STAT_FUNCTIONS_SQL} AND has_function_privilege($1, oid, 'EXECUTE')`, [
      roleName,
    ])
    .values();
  if (callable.length === 0) return DONE;
  const message = `${roleName} can still execute ${callable.flat().join(", ")}.`;
  return { ok: false, error: { kind: "rejected", message } };
}

async function buildDatabase(
  target: BuildTarget,
  dbId: DbId,
  scriptPaths: readonly string[],
  timeoutMs: number,
): DbResult<void> {
  const startNs = Bun.nanoseconds();
  const remainingMs = (): number => Math.max(1, Math.ceil(timeoutMs - elapsedMs(startNs)));
  const db = quoteIdent(dbId);
  const role = quoteIdent(target.readOnlyRole);
  // Database privileges are not copied from template1, and PUBLIC would keep TEMPORARY.
  const created = await inSession(target.adminUrl, remainingMs(), async (session) => {
    await session.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await session.unsafe(`CREATE DATABASE ${db}`);
    await session.unsafe(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
    await session.unsafe(`GRANT CONNECT ON DATABASE ${db} TO ${role}`);
  });
  if (!created.ok) return created;
  const dbUrl = withDatabase(target.adminUrl, dbId);
  for (const scriptPath of scriptPaths) {
    const loaded = await runPsql(dbUrl, scriptPath, remainingMs());
    if (!loaded.ok) return loaded;
  }
  const sealed = await inSession(dbUrl, remainingMs(), async (session) => {
    await grantReadAccess(session, role);
    // autovacuum is off on the benchmark server, so this is the only ANALYZE the planner gets.
    await session.unsafe("VACUUM (ANALYZE, FREEZE)");
    return revokeStatFunctions(session, target.readOnlyRole);
  });
  return sealed.ok ? sealed.value : sealed;
}

export function createPostgresAdmin(config: DialectConnectionConfig): DatabaseAdmin {
  const target = { adminUrl: config.adminUrl, readOnlyRole: roleOf(config.readOnlyUrl) };
  return {
    buildDatabase: (dbId, scriptPaths, timeoutMs) =>
      buildDatabase(target, dbId, scriptPaths, timeoutMs),
    close: () => Promise.resolve(),
  };
}
