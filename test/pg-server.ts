import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPostgresAdmin } from "../src/dialects/postgres/index.ts";
import { type DbId, isDbId } from "../src/types/ids.ts";
import type { DialectConnectionConfig } from "../src/types/dialect.ts";

const INIT_SCRIPT = path.resolve(import.meta.dir, "../infra/postgres-init.sql");
const ADMIN_PASSWORD = "admin_test_password";
const RO_PASSWORD = "ro_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const BUILD_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_CONNECTIONS = 20;

export interface TestServer extends DialectConnectionConfig {
  readonly build: (db: DbId, sql: string) => Promise<void>;
  readonly stop: () => Promise<void>;
}

function sh(argv: readonly string[]): string {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...argv], { stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${exitCode}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

export function dbId(raw: string): DbId {
  if (!isDbId(raw)) throw new Error(`invalid db id ${raw}`);
  return raw;
}

// The data directory lives in memory, so removing the container leaves no volume behind.
export async function startServer(
  container: string,
  maxConnections = DEFAULT_MAX_CONNECTIONS,
): Promise<TestServer> {
  sh([
    ...`docker run -d --pull never --name ${container} -p 127.0.0.1::5432`.split(" "),
    ..."--tmpfs /var/lib/postgresql/data -e".split(" "),
    "POSTGRES_INITDB_ARGS=--locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C.UTF-8",
    `--volume=${INIT_SCRIPT}:/docker-entrypoint-initdb.d/00-sqlbench-roles.sql:ro`,
    ...`-e POSTGRES_USER=bench_admin -e POSTGRES_PASSWORD=${ADMIN_PASSWORD}`.split(" "),
    ...`-e BENCH_PG_RO_PASSWORD=${RO_PASSWORD} postgres:17 -c shared_buffers=32MB`.split(" "),
    ...`-c max_connections=${maxConnections} -c autovacuum=off -c track_activities=off`.split(" "),
  ]);
  const hostPort = sh(["docker", "port", container, "5432"]).split("\n")[0] ?? "";
  const adminUrl = `postgres://bench_admin:${ADMIN_PASSWORD}@${hostPort}/postgres`;
  const readOnlyUrl = `postgres://bench_ro:${RO_PASSWORD}@${hostPort}/postgres`;
  // The entrypoint runs the init script on a server without TCP, so TCP means the roles exist.
  const deadline = Bun.nanoseconds() + CONTAINER_READY_TIMEOUT_MS * 1_000_000;
  while (Bun.spawnSync(["docker", "exec", container, "pg_isready", "-h", "localhost"]).exitCode) {
    if (Bun.nanoseconds() > deadline) throw new Error(`${container} never accepted TCP`);
    await Bun.sleep(READY_POLL_INTERVAL_MS);
  }
  const fixtureDir = await mkdtemp(path.join(tmpdir(), "sqlbench-pg-"));
  return {
    adminUrl,
    readOnlyUrl,
    build: async (db, sql) => {
      const script = path.join(fixtureDir, `${db}.sql`);
      await writeFile(script, sql);
      const admin = createPostgresAdmin({ adminUrl, readOnlyUrl });
      const built = await admin.buildDatabase(db, [script], BUILD_TIMEOUT_MS);
      await admin.close();
      if (!built.ok) throw new Error(`buildDatabase failed: ${built.error.message}`);
    },
    stop: async () => {
      sh(["docker", "rm", "-f", container]);
      await rm(fixtureDir, { recursive: true, force: true });
    },
  };
}
