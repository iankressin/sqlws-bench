import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SQL } from "bun";
import * as Driver from "../src/dialects/postgres/driver.ts";
import { compareTables } from "../src/grader/compare.ts";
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
const SUBMISSION_SIZED_CAPS: ExecCaps = { ...ROOMY_CAPS, maxRows: 100_000, maxBytes: 64 << 20 };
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
// Every row of big is about 110 bytes of record text, 3.3 MB in all, and 3 rows join the one
// wanted row of small. narrow holds no wide column, so only the guard's time per row shows.
const BIG_ROWS = 30_000;
const NARROW_ROWS = 400_000;
const FIXTURE = `
CREATE TABLE small (id int PRIMARY KEY, tag text NOT NULL);
INSERT INTO small SELECT g, CASE WHEN g = 7 THEN 'wanted' ELSE 'other' END FROM generate_series(1, 1000) g;
CREATE TABLE big (id int NOT NULL, grp int NOT NULL, pad text NOT NULL);
INSERT INTO big SELECT g, 1 + g % 10000, repeat('x', 100) FROM generate_series(1, ${BIG_ROWS}) g;
CREATE TABLE narrow (id int NOT NULL, grp int NOT NULL);
INSERT INTO narrow SELECT g, 1 + g % 100000 FROM generate_series(1, ${NARROW_ROWS}) g;
ANALYZE`;
const WANTED = "FROM big b JOIN small s ON s.id = b.grp WHERE s.tag = 'wanted'";
const HITS = `SELECT b.id, b.pad ${WANTED}`;
const CORRELATED = `SELECT b.id, b.pad FROM big b
  WHERE b.grp = (SELECT max(s.id) FROM small s WHERE s.id = b.grp AND s.tag = 'wanted')`;
// The first FETCH fails past 2 * 100,000 + 8 * 4,994 bytes of record text, a 14th of big.
const DROPPED_ROWS_CAPS: ExecCaps = { ...ROOMY_CAPS, maxBytes: 100_000 };
// Each query scans all of big and returns the ids listed first. Only ORDER BY promises an order.
const FENCED_CASES: readonly (readonly [string, string, string, string])[] = [
  ["a join", HITS, "id pad", "6 10006 20006"],
  ["a correlated filter", CORRELATED, "id pad", "6 10006 20006"],
  [
    "ORDER BY, LIMIT and OFFSET",
    `${HITS} ORDER BY b.id DESC LIMIT 2 OFFSET 1`,
    "id pad",
    "10006 6",
  ],
  ["a set operation", `${HITS} UNION ALL ${HITS}`, "id pad", "6 6 10006 10006 20006 20006"],
  ["a CTE", `WITH hit AS (${HITS}) SELECT hit.id AS n, hit.pad FROM hit`, "n pad", "6 10006 20006"],
  ["duplicate names", `SELECT b.id, b.id, b.pad AS id ${WANTED}`, "id id id", "6 10006 20006"],
  ["VALUES", `VALUES (3, 'c'), ((SELECT count(*) FROM big), 'n')`, "column1 column2", "3 30000"],
];
// One third of the rows as a percent, computed in two orders, prints 16 and then 18 decimals.
const ORDERS = "FROM (VALUES ('shipped'), ('open'), ('open')) orders(status)";
const SHIPPED = "COUNT(*) FILTER (WHERE status = 'shipped')";
const SHIPPED_FLAG = "CASE WHEN status = 'shipped' THEN 1.0 ELSE 0 END";
const SAME_QUOTIENT_PAIRS: readonly (readonly [string, string, string])[] = [
  ["a share", `100.0 * ${SHIPPED} / COUNT(*)`, `${SHIPPED}::numeric / COUNT(*) * 100`],
  ["an average", `CAST(${SHIPPED} AS numeric) * 100 / COUNT(*)`, `AVG(${SHIPPED_FLAG}) * 100`],
];
const NARROW_SQL = `SELECT n.id FROM narrow n JOIN small s ON s.id = n.grp WHERE s.tag = 'wanted'`;
// A guard on every scanned row measured 16 times the plain query. On the 4 result rows, 1 to 1.7.
const MAX_GUARD_COST_RATIO = 4;
const TIMED_RUNS = 3;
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
    await using admin = new SQL({ url, max: 1 });
    await admin.unsafe(FIXTURE);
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

  test.each(FENCED_CASES)(
    "the byte guard counts only result rows: %s",
    async (_name, sql, names, ids) => {
      await using pool = Driver.openPool(url);
      const read = await Driver.executeReadOnly(pool, sql, DROPPED_ROWS_CAPS);
      if (!read.ok) throw new Error(read.error.message);
      const { columns, rows } = read.value.table;
      const numbers = rows.map(([cell]) => (cell?.kind === "int" ? cell.value : ""));
      const seen = sql.includes("ORDER BY") ? numbers : numbers.toSorted((a, b) => +a - +b);
      const header = columns.map((column) => column.name).join(" ");
      expect([header, seen.join(" "), read.value.truncated]).toEqual([names, ids, false]);
    },
  );

  test.each(SAME_QUOTIENT_PAIRS)("%s computed in two orders is one value", async (_name, a, b) => {
    await using pool = Driver.openPool(url);
    const read = async (side: string) => {
      const got = await Driver.executeReadOnly(pool, `SELECT ${side} ${ORDERS}`, ROOMY_CAPS);
      if (!got.ok) throw new Error(got.error.message);
      return got.value.table;
    };
    const [gold, candidate] = [await read(a), await read(b)];
    expect([gold.rows[0]?.[0], candidate.rows[0]?.[0]]).toEqual([
      { kind: "decimal", value: "33.3333333333333333" },
      { kind: "decimal", value: "33.333333333333333333" },
    ]);
    expect(compareTables(gold, candidate, { orderByKeys: [] }).strictEx).toBe(true);
  });

  test("the byte guard spends no time on rows a join drops", async () => {
    await using pool = Driver.openPool(url);
    await using plain = new SQL({ url, max: 1 });
    // A cursor never runs in parallel, so the plain query must not either.
    await plain.unsafe("SET max_parallel_workers_per_gather = 0");
    const fastest = async (run: () => Promise<number>): Promise<number> => {
      const times: number[] = [];
      for (let turn = 0; turn < TIMED_RUNS; turn += 1) times.push(await run());
      return Math.min(...times);
    };
    const unguardedMs = await fastest(async () => {
      const started = Bun.nanoseconds();
      expect(await plain.unsafe<unknown[][]>(NARROW_SQL).values()).toHaveLength(4);
      return Driver.elapsedMs(started);
    });
    const guardedMs = await fastest(async () => {
      const read = await Driver.executeReadOnly(pool, NARROW_SQL, SUBMISSION_SIZED_CAPS);
      if (!read.ok) throw new Error(read.error.message);
      expect(read.value.table.rows).toHaveLength(4);
      return read.value.execMs;
    });
    expect(guardedMs).toBeLessThan(MAX_GUARD_COST_RATIO * unguardedMs);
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
    const read = await Driver.executeReadOnly(pool, sql, SUBMISSION_SIZED_CAPS);
    if (!read.ok) throw new Error(read.error.message);
    const fetches = new Set(read.value.table.rows.map(([cell]) => JSON.stringify(cell))).size;
    expect([read.value.table.rows.length, read.value.truncated]).toEqual([100_000, false]);
    expect(fetches).toBeLessThanOrEqual(100_000 / 500);
  });
});
