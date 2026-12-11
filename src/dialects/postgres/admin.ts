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

async function inSession(
  url: string,
  timeoutMs: number,
  work: (session: SQL) => Promise<void>,
): DbResult<void> {
  const session = openPool(url, { statement_timeout: String(timeoutMs) });
  try {
    await work(session);
    return DONE;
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
  // autovacuum is off on the benchmark server, so this is the only ANALYZE the planner gets.
  return inSession(dbUrl, remainingMs(), async (session) => {
    await grantReadAccess(session, role);
    await session.unsafe("VACUUM (ANALYZE, FREEZE)");
  });
}

export function createPostgresAdmin(config: DialectConnectionConfig): DatabaseAdmin {
  const target = { adminUrl: config.adminUrl, readOnlyRole: roleOf(config.readOnlyUrl) };
  return {
    buildDatabase: (dbId, scriptPaths, timeoutMs) =>
      buildDatabase(target, dbId, scriptPaths, timeoutMs),
    close: () => Promise.resolve(),
  };
}
