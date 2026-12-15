import type { SQL } from "bun";
import type { DbId } from "../../types/ids.ts";
import type { Result } from "../../types/result.ts";
import type { DatabaseAdmin, DbError, DialectConnectionConfig } from "../../types/dialect.ts";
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
const OWNER_PASSWORD_BYTES = 16;
const OWNER_LOCK_TIMEOUT_MS = 10_000;
const MAX_IDENTIFIER_BYTES = 63;
const DONE: Result<void, DbError> = { ok: true, value: undefined };
// Corpus scripts come from upstream repos, so each runs as a role that owns only its own database.
// Earlier builds shared bench_owner, which goes once nothing depends on it.
const ownerRoleOf = (dbId: DbId): string => `bench_owner_${dbId}`;
const ensureOwnerSql = (owner: string): string => `DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${owner}') THEN CREATE ROLE ${quoteIdent(owner)}; END IF;
  ALTER ROLE ${quoteIdent(owner)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  IF NOT EXISTS (SELECT FROM pg_shdepend JOIN pg_roles r ON r.oid = refobjid WHERE rolname = 'bench_owner')
    THEN DROP ROLE IF EXISTS bench_owner; END IF;
END $$`;
// pg_db_role_setting applies at login, so the admin clears it before the seal session opens.
const SETTINGS_SQL = `SELECT concat('ALTER ROLE ', CASE setrole WHEN 0 THEN 'ALL' ELSE setrole::regrole::text END,
  ' IN DATABASE ' || quote_ident(datname), ' RESET ALL')
  FROM pg_db_role_setting LEFT JOIN pg_database ON pg_database.oid = setdatabase
  WHERE datname = $1 OR setrole = $2::regrole`;
const STAT_FUNCTIONS_SQL =
  "SELECT oid::regprocedure::text FROM pg_proc WHERE proname ~ '^pg_stat_get_(activity$|backend_)'";
// Each branch names one way bench_ro could reach past the tables or meet skewed settings.
// $1 is bench_ro and $2 the owner.
const ESCALATIONS_SQL = `
SELECT format('%s is a superuser', rolname) FROM pg_roles WHERE rolname IN ($1, $2) AND rolsuper
UNION ALL SELECT format('%s belongs to %s', member::regrole, roleid::regrole) FROM pg_auth_members
  WHERE member IN (SELECT oid FROM pg_roles WHERE rolname IN ($1, $2))
UNION ALL SELECT format('superuser %s owns %s', owner::regrole, object) FROM (
    SELECT oid::regclass::text, relowner, relnamespace FROM pg_class
    UNION ALL SELECT oid::regprocedure::text, proowner, pronamespace FROM pg_proc
  ) AS o (object, owner, namespace)
  WHERE owner IN (SELECT oid FROM pg_roles WHERE rolsuper) AND namespace NOT IN
    ('pg_catalog'::regnamespace, 'information_schema'::regnamespace, 'pg_toast'::regnamespace)
UNION ALL SELECT format('%s can still execute %s', $1::text, fn) FROM (${STAT_FUNCTIONS_SQL}) AS s (fn)
  WHERE has_function_privilege($1, fn::regprocedure, 'EXECUTE')
UNION ALL SELECT format('role %s keeps %s in database %s', setrole::regrole, setconfig, setdatabase)
  FROM pg_db_role_setting WHERE setrole = $2::regrole
    OR setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
ORDER BY 1`;

async function inSession<T>(
  url: string,
  timeoutMs: number,
  work: (session: SQL) => Promise<T>,
): DbResult<T> {
  // A script owns public in its database, so a function there could shadow a built-in for the admin.
  const session = openPool(url, {
    statement_timeout: String(timeoutMs),
    search_path: "pg_catalog",
  });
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

// The owner can log in only inside here, with a password made for this build.
async function loadAsOwner(
  adminUrl: string,
  ownerUrl: string,
  scriptPaths: readonly string[],
  remainingMs: () => number,
): DbResult<void> {
  const owner = quoteIdent(roleOf(ownerUrl));
  const bytes = crypto.getRandomValues(new Uint8Array(OWNER_PASSWORD_BYTES));
  const password = Buffer.from(bytes).toString("hex");
  const unlocked = await inSession(adminUrl, remainingMs(), (session) =>
    session.unsafe(`ALTER ROLE ${owner} PASSWORD '${password}'`),
  );
  if (!unlocked.ok) return unlocked;
  const loginUrl = new URL(ownerUrl);
  loginUrl.password = password;
  try {
    for (const scriptPath of scriptPaths) {
      const loaded = await runPsql(loginUrl.toString(), scriptPath, remainingMs());
      if (!loaded.ok) return loaded;
    }
    return DONE;
  } finally {
    await using session = openPool(adminUrl, { statement_timeout: String(OWNER_LOCK_TIMEOUT_MS) });
    await session.unsafe(`ALTER ROLE ${owner} PASSWORD NULL`);
  }
}

async function resetSettings(session: SQL, dbId: DbId, owner: string): Promise<void> {
  const resets = await session.unsafe<unknown[][]>(SETTINGS_SQL, [dbId, owner]).values();
  for (const [reset] of resets) {
    if (typeof reset !== "string") throw new Error(`pg_db_role_setting returned ${String(reset)}`);
    await session.unsafe(reset);
  }
}

// bench_owner owns every schema and table it made, so a script could have granted bench_ro writes.
async function grantOnlyReads(session: SQL, role: string): Promise<void> {
  const schemas = await session
    .unsafe<unknown[][]>(
      "SELECT quote_ident(nspname) FROM pg_namespace WHERE nspname <> 'information_schema' AND nspname NOT LIKE 'pg\\_%' ORDER BY 1",
    )
    .values();
  for (const [schema] of schemas) {
    if (typeof schema !== "string")
      throw new Error(`pg_namespace returned schema ${String(schema)}`);
    await session.unsafe(`REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC, ${role}`);
    await session.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM PUBLIC, ${role}`);
    await session.unsafe(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
    await session.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
  }
}

// These functions would show one trial another trial's SQL. template1 revokes them, but a server
// set up before that revoke still grants them, so every build revokes them again.
async function revokeStatFunctions(session: SQL): Promise<void> {
  const functions = await session.unsafe<unknown[][]>(STAT_FUNCTIONS_SQL).values();
  for (const [fn] of functions) {
    if (typeof fn !== "string") throw new Error(`pg_proc returned function ${String(fn)}`);
    await session.unsafe(`REVOKE EXECUTE ON FUNCTION ${fn} FROM PUBLIC`);
  }
}

async function seal(session: SQL, target: BuildTarget, db: string, owner: string): DbResult<void> {
  const role = quoteIdent(target.readOnlyRole);
  await session.unsafe(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC, ${role}`);
  await grantOnlyReads(session, role);
  // autovacuum is off on the benchmark server, so this is the only ANALYZE the planner gets.
  await session.unsafe("VACUUM (ANALYZE, FREEZE)");
  await revokeStatFunctions(session);
  const escalations = await session
    .unsafe<unknown[][]>(ESCALATIONS_SQL, [target.readOnlyRole, owner])
    .values();
  if (escalations.length > 0) {
    const message = `${escalations.flat().join("; ")}.`;
    return { ok: false, error: { kind: "rejected", message } };
  }
  // bench_ro may connect only after every check passes, so a failed build stays out of its reach.
  await session.unsafe(`GRANT CONNECT ON DATABASE ${db} TO ${role}`);
  return DONE;
}

async function buildDatabase(
  target: BuildTarget,
  dbId: DbId,
  scriptPaths: readonly string[],
  timeoutMs: number,
): DbResult<void> {
  const startNs = Bun.nanoseconds();
  const remainingMs = (): number => Math.max(1, Math.ceil(timeoutMs - elapsedMs(startNs)));
  const [db, owner] = [quoteIdent(dbId), ownerRoleOf(dbId)];
  // PostgreSQL would cut a longer name, so two databases could end up sharing one owner.
  if (Buffer.byteLength(owner) > MAX_IDENTIFIER_BYTES) {
    const message = `Owner role ${owner} is longer than ${MAX_IDENTIFIER_BYTES} bytes.`;
    return { ok: false, error: { kind: "rejected", message } };
  }
  // Database privileges are not copied from template1, and PUBLIC would keep CONNECT and TEMPORARY.
  const created = await inSession(target.adminUrl, remainingMs(), async (session) => {
    await session.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await session.unsafe(ensureOwnerSql(owner));
    await session.unsafe(`CREATE DATABASE ${db} OWNER ${quoteIdent(owner)}`);
    await session.unsafe(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
  });
  if (!created.ok) return created;
  const dbUrl = withDatabase(target.adminUrl, dbId);
  const ownerUrl = new URL(dbUrl);
  ownerUrl.username = owner;
  const loaded = await loadAsOwner(target.adminUrl, ownerUrl.toString(), scriptPaths, remainingMs);
  if (!loaded.ok) return loaded;
  const reset = await inSession(target.adminUrl, remainingMs(), (session) =>
    resetSettings(session, dbId, owner),
  );
  if (!reset.ok) return reset;
  const sealed = await inSession(dbUrl, remainingMs(), (session) =>
    seal(session, target, db, owner),
  );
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
