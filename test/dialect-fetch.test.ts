import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { SQL } from "bun";
import * as Driver from "../src/dialects/postgres/driver.ts";
import type * as T from "../src/types.ts";

// The driver's read path needs a server but no roles, fixture or adapter, so it gets a bare one.
const CONTAINER = `sqlbench-test-3d-fetch-${process.pid}`;
const PASSWORD = "fetch_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const SETUP_TIMEOUT_MS = 120_000;
const INTEGRATION_TEST_TIMEOUT_MS = 20_000;
const QUERY_TIMEOUT_MS = 10_000;
const ROOMY_CAPS: T.ExecCaps = { timeoutMs: QUERY_TIMEOUT_MS, maxRows: 1_000, maxBytes: 1_000_000 };
const DOCKER_RUN = [
  ...`docker run -d --pull never --name ${CONTAINER} --tmpfs /var/lib/postgresql/data`.split(" "),
  ...`-p 127.0.0.1::5432 -e POSTGRES_USER=bench_admin -e POSTGRES_PASSWORD=${PASSWORD}`.split(" "),
  ..."postgres:17 -c shared_buffers=32MB -c max_connections=20 -c autovacuum=off".split(" "),
];

setDefaultTimeout(INTEGRATION_TEST_TIMEOUT_MS);

function sh(argv: readonly string[]): string {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...argv], { stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${exitCode}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

describe("postgres:17 reads", () => {
  let url = "";

  beforeAll(async () => {
    sh(DOCKER_RUN);
    url = `postgres://bench_admin:${PASSWORD}@${sh(["docker", "port", CONTAINER, "5432"]).split("\n")[0] ?? ""}/postgres`;
    // The entrypoint runs its setup on a server without TCP, so TCP means setup is done.
    const deadline = Bun.nanoseconds() + CONTAINER_READY_TIMEOUT_MS * 1_000_000;
    while (Bun.spawnSync(["docker", "exec", CONTAINER, "pg_isready", "-h", "localhost"]).exitCode) {
      if (Bun.nanoseconds() > deadline) throw new Error(`${CONTAINER} never accepted TCP`);
      await Bun.sleep(READY_POLL_INTERVAL_MS);
    }
  }, SETUP_TIMEOUT_MS);

  afterAll(() => {
    sh(["docker", "rm", "-f", "-v", CONTAINER]);
  });

  test("a backend that dies mid-read throws its own error, not the failed rollback's", async () => {
    await using admin = new SQL({ url, max: 1 });
    await using pool = Driver.openPool(url);
    const killed = Driver.inTransaction(pool, "READ ONLY", QUERY_TIMEOUT_MS, async (conn) => {
      const pid = (await conn.unsafe<unknown[][]>("SELECT pg_backend_pid()").values())[0]?.[0];
      await admin.unsafe("SELECT pg_terminate_backend($1)", [pid]);
      return conn.unsafe<unknown[][]>("SELECT 1").values();
    });
    const error = await killed.catch((thrown: unknown) => thrown);
    const cause = error instanceof Error ? String(error.cause) : null;
    expect([String(error), cause]).toEqual([
      "Error: PostgreSQL failed outside the query",
      "PostgresError: terminating connection due to administrator command",
    ]);
  });

  test("a byte cap stops the read near the cap", async () => {
    await using ro = new SQL({ url, max: 1 });
    const readWide = (maxBytes: number) =>
      ro.begin("read only", async (tx) => {
        const wideSql = "SELECT repeat('x', 1000) FROM generate_series(1, 50)";
        const capped = await Driver.fetchCapped(tx, wideSql, { ...ROOMY_CAPS, maxBytes });
        const unread = await tx.unsafe<unknown[]>("MOVE FORWARD ALL FROM bench_rows");
        return [capped.ok && capped.value.table.rows.length, unread.count];
      });
    // Rows of 1,000 bytes: the first batch alone passes a 500 byte cap, and once the host knows the
    // width it reads one row past a 20,000 byte cap, not maxRows + 1.
    expect(await readWide(500)).toEqual([0, 50 - Driver.FIRST_FETCH_ROWS]);
    expect(await readWide(20_000)).toEqual([20, 50 - 21]);
  });

  // A FETCH gives its rows one statement_timestamp(), so the distinct values count the FETCHes.
  test("a large read takes at least 500 rows per round trip", async () => {
    await using pool = Driver.openPool(url);
    const sql = "SELECT statement_timestamp() FROM generate_series(1, 100000)";
    const caps = { ...ROOMY_CAPS, maxRows: 100_000, maxBytes: 64 << 20 };
    const read = await Driver.executeReadOnly(pool, sql, caps);
    if (!read.ok) throw new Error(read.error.message);
    const fetches = new Set(read.value.table.rows.map(([cell]) => JSON.stringify(cell))).size;
    expect([read.value.table.rows.length, read.value.truncated]).toEqual([100_000, false]);
    expect(fetches).toBeLessThanOrEqual(100_000 / 500);
  });
});
