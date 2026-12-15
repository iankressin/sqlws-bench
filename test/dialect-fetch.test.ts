import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SQL } from "bun";
import * as Driver from "../src/dialects/postgres/driver.ts";
import type { ExecCaps } from "../src/types/dialect.ts";

// The driver's read path needs a server but no roles, fixture or adapter, so it gets a bare one.
const CONTAINER = `sqlbench-test-3d-fetch-${process.pid}`;
const PASSWORD = "fetch_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const SETUP_TIMEOUT_MS = 120_000;
const INTEGRATION_TEST_TIMEOUT_MS = 20_000;
const QUERY_TIMEOUT_MS = 10_000;
const ROOMY_CAPS: ExecCaps = { timeoutMs: QUERY_TIMEOUT_MS, maxRows: 1_000, maxBytes: 1_000_000 };
const PEAK_CAP_BYTES = 1 << 20;
// One FETCH may carry twice the cap plus 5 bytes a row; the rest is room for the runtime.
const MAX_PEAK_GROWTH_MB = 32;
const NARROW_THEN_WIDE_SQL = `SELECT CASE WHEN g <= 1000 THEN 'x' ELSE repeat('x', 20000000) END
  FROM generate_series(1, 1050) g`;
// maxRSS only grows, so a child process reads once to warm up and reports its growth after that.
const PEAK_CHILD = `import * as Driver from ${JSON.stringify(path.resolve(import.meta.dir, "../src/dialects/postgres/driver.ts"))};
const pool = Driver.openPool(Bun.env.READ_URL ?? "");
const caps = { timeoutMs: 60_000, maxRows: 100_000, maxBytes: ${PEAK_CAP_BYTES} };
await Driver.executeReadOnly(pool, "SELECT repeat('x', 1000) FROM generate_series(1, 2000)", caps);
const before = process.resourceUsage().maxRSS;
const read = await Driver.executeReadOnly(pool, Bun.env.READ_SQL ?? "", caps);
const grownMb = (process.resourceUsage().maxRSS - before) / 1024;
console.log(read.ok ? \`\${read.value.table.rows.length} \${read.value.truncated} \${grownMb}\` : read.error.message);
await pool.close();`;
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

  // Rows of 1,000 bytes: later batches ask only for the rows that fit, so 20,000 bytes keep 20 rows,
  // even of quotes, which double in the text the byte guard counts.
  test("a byte cap keeps the rows that fit under it", async () => {
    await using pool = Driver.openPool(url);
    const read = async (text: string, maxBytes: number) => {
      const sql = `SELECT repeat('${text}', 1000) FROM generate_series(1, 50)`;
      const capped = await Driver.executeReadOnly(pool, sql, { ...ROOMY_CAPS, maxBytes });
      return capped.ok ? [capped.value.table.rows.length, capped.value.truncated] : capped.error;
    };
    const reads = [await read("x", 500), await read("x", 20_000), await read('"', 20_000)];
    expect(reads).toEqual([
      [0, true],
      [20, true],
      [20, true],
    ]);
  });

  test(
    "rows wider than the ones before cannot carry a FETCH past the byte cap",
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "sqlbench-3d-peak-"));
      const script = path.join(dir, "peak.ts");
      await writeFile(script, PEAK_CHILD);
      const env = { ...Bun.env, READ_URL: url, READ_SQL: NARROW_THEN_WIDE_SQL };
      const child = Bun.spawnSync([process.execPath, script], { env, stderr: "pipe" });
      await rm(dir, { recursive: true, force: true });
      expect([child.exitCode, child.stderr.toString()]).toEqual([0, ""]);
      const [rows = "", truncated, grownMb = ""] = child.stdout.toString().trim().split(" ");
      // The FETCH that meets the wide rows fails as a whole, so the result keeps the earlier batches.
      expect([Number(rows) <= 1000, truncated]).toEqual([true, "true"]);
      expect(Number(grownMb)).toBeLessThan(MAX_PEAK_GROWTH_MB);
    },
    4 * INTEGRATION_TEST_TIMEOUT_MS,
  );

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
