import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { SQL } from "bun";
import { createPostgresDialect } from "../src/dialects/postgres/index.ts";
import type { ExecCaps } from "../src/types/dialect.ts";
import { dbId, startServer, type TestServer } from "./pg-server.ts";

const CONTAINER = `sqlbench-test-5t-sessions-${process.pid}`;
const SETUP_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 60_000;
// One pool of four connections per database held 48 connections here, more than the server takes.
const DATABASES = 12;
const IDLE_SESSIONS_KEPT = 4;
const MAX_OPEN_SESSIONS = 16;
// PostgreSQL frees a closed session's slot a moment after the close. The server takes every open
// session, as many that are leaving, 3 connections it keeps for superusers, and the counter.
const MAX_CONNECTIONS = 2 * MAX_OPEN_SESSIONS + 4;
const BURST = 24;
const SLOW_SQL = "SELECT count(*) FROM generate_series(1, 5000000)";
const SAMPLE_MS = 10;
const SETTLE_POLL_MS = 20;
const SETTLE_POLLS = 100;
const CAPS: ExecCaps = { timeoutMs: 10_000, maxRows: 10, maxBytes: 64 * 1024 };
const OPEN_SQL = "SELECT count(*)::int FROM pg_stat_activity WHERE usename = 'bench_ro'";
// A session holds a virtualxid lock while it is in a transaction. A backend that the client has
// closed holds none, so this counts the sessions in use without the backends that are leaving.
const BUSY_SQL = `SELECT count(*)::int FROM pg_locks JOIN pg_stat_activity USING (pid)
  WHERE locktype = 'virtualxid' AND usename = 'bench_ro'`;
const NAMES = Array.from({ length: DATABASES }, (_, at) => dbId(`bench_serial_${at}`));

setDefaultTimeout(TEST_TIMEOUT_MS);

describe("postgres sessions", () => {
  let server: TestServer;
  let counter: SQL;
  const count = async (sql: string): Promise<number> =>
    Number((await counter.unsafe<unknown[][]>(sql).values())[0]?.[0]);
  const open = (): Promise<number> => count(OPEN_SQL);
  // A closed session's backend takes a moment to leave pg_stat_activity.
  const settled = async (limit: number): Promise<number> => {
    for (let poll = 0; poll < SETTLE_POLLS && (await open()) > limit; poll += 1) {
      await Bun.sleep(SETTLE_POLL_MS);
    }
    return open();
  };

  beforeAll(async () => {
    server = await startServer(CONTAINER, MAX_CONNECTIONS);
    for (const name of NAMES)
      await server.build(name, "CREATE TABLE t (id int); INSERT INTO t VALUES (1);");
    counter = new SQL({ url: server.adminUrl, max: 1 });
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await counter?.close();
    await server?.stop();
  });

  test("a serial pass over more databases than pools of four allowed holds few sessions", async () => {
    const adapter = await createPostgresDialect(server);
    try {
      for (const name of NAMES) {
        const read = await adapter.executeReadOnly(name, "SELECT id FROM t", CAPS);
        expect(read).toMatchObject({ ok: true, value: { table: { rows: [[{ value: "1" }]] } } });
        expect(await open()).toBeLessThanOrEqual(IDLE_SESSIONS_KEPT + 1);
      }
      expect(await settled(IDLE_SESSIONS_KEPT)).toBeLessThanOrEqual(IDLE_SESSIONS_KEPT);
    } finally {
      await adapter.close();
    }
    expect(await settled(0)).toBe(0);
  });

  test("a burst of concurrent reads waits for a session instead of passing the limit", async () => {
    const adapter = await createPostgresDialect(server);
    let peak = 0;
    let running = true;
    const sampling = (async () => {
      while (running) {
        peak = Math.max(peak, await count(BUSY_SQL));
        await Bun.sleep(SAMPLE_MS);
      }
    })();
    try {
      const reads = Array.from({ length: BURST }, (_, at) =>
        adapter.executeReadOnly(dbId(`bench_serial_${at % DATABASES}`), SLOW_SQL, CAPS),
      );
      const done = await Promise.all(reads);
      expect(done.filter((read) => !read.ok)).toEqual([]);
    } finally {
      running = false;
      await sampling;
      await adapter.close();
    }
    expect(peak).toBeGreaterThan(IDLE_SESSIONS_KEPT);
    expect(peak).toBeLessThanOrEqual(MAX_OPEN_SESSIONS);
  });
});
