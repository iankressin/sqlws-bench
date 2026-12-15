import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { SQL } from "bun";
import { createPostgresDialect } from "../src/dialects/postgres/index.ts";
import { findCounterexample } from "../src/grader/counterexample.ts";
import type { CanonicalValue } from "../src/types/canonical.ts";
import type { SchemaCatalog, SyntheticTable, TableSchema } from "../src/types/schema.ts";
import type { SqlAstInfo } from "../src/types/sql-ast.ts";
import type { DialectAdapter } from "../src/types/dialect.ts";
import { dbId, startServer, type TestServer } from "./pg-server.ts";

const CONTAINER = `sqlbench-test-3s-copy-${process.pid}`;
const SETUP_TIMEOUT_MS = 120_000;
const INTEGRATION_TEST_TIMEOUT_MS = 30_000;
const QUERY_TIMEOUT_MS = 10_000;
const HOLD_S = 0.3;
const BUSY_EVALUATIONS = 6;
const IDLE_SESSIONS_KEPT = 4;
const SETTLE_POLL_MS = 20;
const SETTLE_POLLS = 100;
const [DB, OTHER] = [dbId("bench_shop"), dbId("bench_other")];
const COPY_OF_OTHER = `bench_synth_${OTHER}`;
const OPEN_SESSIONS_SQL = `SELECT count(*)::int FROM pg_stat_activity
  WHERE datname = 'bench_synth_${DB}' AND usename = 'bench_ro'`;

// percent is made before the function its CHECK calls, so one pass in creation order cannot
// copy it. The rows are there to show that none of them reaches a synthetic session.
const FIXTURE_SQL = `
CREATE SCHEMA consumer_div;
CREATE TYPE mood AS ENUM ('sad', 'ok', 'happy');
CREATE DOMAIN consumer_div.percent AS numeric(5,2);
CREATE FUNCTION consumer_div.in_range(value numeric) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS 'SELECT value BETWEEN 0 AND 100';
ALTER DOMAIN consumer_div.percent ADD CONSTRAINT in_range CHECK (consumer_div.in_range(VALUE));
CREATE FUNCTION consumer_div.tier(discount consumer_div.percent) RETURNS text
  LANGUAGE sql STABLE AS 'SELECT CASE WHEN discount >= 50 THEN ''gold'' ELSE ''basic'' END';
CREATE TABLE consumer_div.users (
  id integer PRIMARY KEY, feeling mood NOT NULL, discount consumer_div.percent);
CREATE TABLE orders (id integer PRIMARY KEY,
  user_id integer NOT NULL REFERENCES consumer_div.users (id), total integer NOT NULL);
CREATE TABLE notes (id integer PRIMARY KEY, body text);
CREATE TABLE tags (id integer PRIMARY KEY, label text);
INSERT INTO consumer_div.users VALUES (1, 'ok', 10), (2, 'sad', 60);
INSERT INTO orders VALUES (1, 1, 5), (2, 2, 7), (3, 2, 9);
`;
const OTHER_SQL = "CREATE TABLE item (id integer PRIMARY KEY, name text);";

const USERS = "consumer_div.users";
const SURVIVORS: readonly (readonly [string, string, string])[] = [
  [
    "a table qualified with public",
    "SELECT id, total FROM orders",
    "SELECT id, total FROM public.orders",
  ],
  [
    "a table outside public with an enum, a domain and a function",
    `SELECT feeling, count(*) FROM ${USERS} WHERE consumer_div.tier(discount) = 'basic' GROUP BY feeling`,
    `SELECT u.feeling, count(u.id) FROM ${USERS} AS u WHERE consumer_div.tier(u.discount) <> 'gold' GROUP BY 1`,
  ],
  [
    "a join across two schemas",
    `SELECT o.id FROM orders o JOIN ${USERS} u ON u.id = o.user_id WHERE u.feeling = 'ok'`,
    `SELECT id FROM public.orders WHERE user_id IN (SELECT id FROM ${USERS} WHERE feeling = 'ok'::mood)`,
  ],
];

// The copy's logins, its owner, who owns what the source defined, and the tables left in it.
const COPY_STATE_SQL = `SELECT
  (SELECT array_agg(DISTINCT usename::text) FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()),
  (SELECT datdba::regrole::text FROM pg_database WHERE datname = current_database()),
  (SELECT array_agg(DISTINCT owner::regrole::text) FROM (
    SELECT nspowner FROM pg_namespace WHERE nspname = 'consumer_div'
    UNION ALL SELECT typowner FROM pg_type WHERE typname IN ('mood', 'percent')
    UNION ALL SELECT proowner FROM pg_proc WHERE proname IN ('in_range', 'tier')
      AND pronamespace = 'consumer_div'::regnamespace) AS o (owner)),
  (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT LIKE 'pg\\_%'
      AND n.nspname <> 'information_schema')`;

// Settings a server or a role may carry. The first three change which plan reads notes, and the
// rest change how a date, an interval and a float are spelled.
const SKEWED_SETTINGS: readonly (readonly [string, string])[] = [
  ["enable_seqscan", "off"],
  ["enable_bitmapscan", "off"],
  ["random_page_cost", "0.01"],
  ["DateStyle", "German"],
  ["IntervalStyle", "iso_8601"],
  ["extra_float_digits", "-5"],
];

setDefaultTimeout(INTEGRATION_TEST_TIMEOUT_MS);

const int = (value: number): CanonicalValue => ({ kind: "int", value: String(value) });

describe("the synthetic copy of a task database on postgres:17", () => {
  let server: TestServer | null = null;
  let adapter: DialectAdapter | null = null;
  let catalog: SchemaCatalog | null = null;

  const lab = (): TestServer => {
    if (server === null) throw new Error("integration setup did not finish");
    return server;
  };
  const live = (): DialectAdapter => {
    if (adapter === null) throw new Error("integration setup did not finish");
    return adapter;
  };
  const shop = (): SchemaCatalog => {
    if (catalog === null) throw new Error("integration setup did not finish");
    return catalog;
  };
  const table = (tables: readonly TableSchema[], name: string): TableSchema => {
    const found = tables.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`no table ${name} in the catalog`);
    return found;
  };
  const admin = (database: string): SQL => {
    const url = new URL(lab().adminUrl);
    url.pathname = `/${database}`;
    return new SQL({ url: url.toString(), max: 1 });
  };

  async function check(gold: string, candidate: string) {
    const parsed = async (sql: string): Promise<{ sql: string; ast: SqlAstInfo }> => {
      const ast = await live().parseAndValidateSelect(sql);
      if (!ast.ok) throw new Error(`${sql} was rejected: ${ast.error.message}`);
      return { sql, ast: ast.value };
    };
    const request = {
      catalog: shop(),
      golds: [await parsed(gold)],
      candidate: await parsed(candidate),
    };
    return findCounterexample(live(), request);
  }

  // What one more adapter, as one more grade process would open, reads from the only item.
  async function onItem(sql: string): Promise<unknown> {
    const fresh = await createPostgresDialect(lab());
    try {
      const item = table((await fresh.introspectSchema(OTHER)).tables, "item");
      const instance = [{ table: item, rows: [[int(1), { kind: "null" as const }]] }];
      const ran = await fresh.evalOnSyntheticInstance(OTHER, instance, [sql], QUERY_TIMEOUT_MS);
      if (!ran.ok) return ran.error;
      const [result] = ran.value;
      return result?.ok === true ? result.value.rows[0]?.[0] : result?.error;
    } finally {
      await fresh.close();
    }
  }

  beforeAll(async () => {
    server = await startServer(CONTAINER);
    await server.build(DB, FIXTURE_SQL);
    await server.build(OTHER, OTHER_SQL);
    adapter = await createPostgresDialect(server);
    catalog = await adapter.introspectSchema(DB);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await adapter?.close();
    await server?.stop();
  });

  test.each(SURVIVORS)("%s survives the check", async (_name, gold, candidate) => {
    expect(await check(gold, candidate)).toMatchObject({ kind: "survived" });
  });

  test("a candidate that counts another thing over an enum column is refuted", async () => {
    const gold = `SELECT count(*) FROM ${USERS} WHERE feeling = 'ok'`;
    const outcome = await check(gold, gold.replace("*", "DISTINCT feeling"));
    expect(outcome).toMatchObject({ kind: "refuted" });
  });

  test("the copy has the source's owner, the read-only role's login, and no row", async () => {
    const tables = shop().tables.filter(({ name }) => name === "users" || name === "orders");
    const counts = [`SELECT count(*) FROM ${USERS}`, "SELECT count(*) FROM orders"];
    const real = await live().executeReadOnly(DB, counts.join(" UNION ALL "), {
      timeoutMs: QUERY_TIMEOUT_MS,
      maxRows: 10,
      maxBytes: 1_000,
    });
    expect(real).toMatchObject({ ok: true, value: { table: { rows: [[int(2)], [int(3)]] } } });
    const instance = tables.map((entry) => ({ table: entry, rows: [] }));
    const synthetic = await live().evalOnSyntheticInstance(DB, instance, counts, QUERY_TIMEOUT_MS);
    const empty = { ok: true, value: { rows: [[int(0)]] } };
    expect(synthetic).toMatchObject({ ok: true, value: [empty, empty] });
    await using copy = admin(`bench_synth_${DB}`);
    const owner = `bench_owner_${DB}`;
    expect(await copy.unsafe(COPY_STATE_SQL).values()).toEqual([[["bench_ro"], owner, [owner], 0]]);
  });

  test("a copy is refused over a stranger, built once, and built anew for a changed source", async () => {
    const name = COPY_OF_OTHER;
    await using server = admin("postgres");
    const oid = async (): Promise<unknown> => {
      const found = `SELECT oid::int FROM pg_database WHERE datname = '${name}'`;
      return server.unsafe<unknown[][]>(found).values();
    };
    await server.unsafe(`CREATE DATABASE ${name}`);
    const stranger = await oid();
    expect(await onItem("SELECT id FROM item")).toMatchObject({ kind: "rejected" });
    expect(await oid()).toEqual(stranger);
    await server.unsafe(`DROP DATABASE ${name}`);
    expect(await onItem("SELECT id FROM item")).toEqual(int(1));
    const built = await oid();
    expect(await onItem("SELECT added() FROM item")).toMatchObject({ kind: "catalog" });
    expect(await oid()).toEqual(built);
    await using source = admin(OTHER);
    await source.unsafe(`SET ROLE bench_owner_${OTHER};
      CREATE FUNCTION added() RETURNS integer LANGUAGE sql AS 'SELECT 7'; RESET ROLE`);
    expect(await onItem("SELECT added() FROM item")).toEqual(int(7));
    expect(await oid()).not.toEqual(built);
  });

  // The build waits on the lock a second grade process would hold. A cancel reads as a timeout,
  // as statement_timeout does, and an ended session throws.
  test("a copy build that failed runs again on the next evaluation", async () => {
    await using holder = admin("postgres");
    await using server = admin("postgres");
    const fresh = await createPostgresDialect(lab());
    const item = table((await fresh.introspectSchema(OTHER)).tables, "item");
    const instance = [{ table: item, rows: [] }];
    const evaluate = (): Promise<string> =>
      fresh
        .evalOnSyntheticInstance(OTHER, instance, ["SELECT id FROM item"], QUERY_TIMEOUT_MS)
        .then((ran) => (ran.ok ? "ok" : ran.error.kind), String);
    const failed = async (stop: "pg_cancel_backend" | "pg_terminate_backend"): Promise<string> => {
      const outcome = evaluate();
      const waiting = "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted";
      for (let poll = 0; poll < SETTLE_POLLS; poll += 1) {
        const [waiter] = await server.unsafe<unknown[][]>(waiting).values();
        if (waiter !== undefined) await server.unsafe(`SELECT ${stop}($1)`, [waiter[0]]);
        if (waiter !== undefined) break;
        await Bun.sleep(SETTLE_POLL_MS);
      }
      return outcome;
    };
    try {
      await holder.unsafe("SELECT pg_advisory_lock(hashtextextended($1, 0))", [COPY_OF_OTHER]);
      const outcomes = [await failed("pg_cancel_backend"), await failed("pg_terminate_backend")];
      await holder.unsafe("SELECT pg_advisory_unlock_all()");
      expect([...outcomes, await evaluate()]).toEqual([
        "timeout",
        "Error: PostgreSQL failed outside the query",
        "ok",
      ]);
    } finally {
      await fresh.close();
    }
  });

  // Each side builds its first table, then sleeps inside a rule before it builds the table the
  // other side already holds. Without a turn per schema that is a deadlock.
  test("two processes that build the same tables in opposite order take turns", async () => {
    const second = await createPostgresDialect(lab());
    try {
      const slow = (name: string): SyntheticTable => {
        const rules = { ruleSql: [`SELECT pg_sleep(${HOLD_S})`] };
        return { table: { ...table(shop().tables, name), ...rules }, rows: [] };
      };
      const quick = (name: string): SyntheticTable => {
        return { table: { ...table(shop().tables, name) }, rows: [] };
      };
      const sqls = ["SELECT count(*) FROM notes, tags"];
      const both = await Promise.all([
        live().evalOnSyntheticInstance(DB, [slow("notes"), quick("tags")], sqls, QUERY_TIMEOUT_MS),
        second.evalOnSyntheticInstance(DB, [slow("tags"), quick("notes")], sqls, QUERY_TIMEOUT_MS),
      ]);
      expect(both).toMatchObject([{ ok: true }, { ok: true }]);
    } finally {
      await second.close();
    }
  });

  // An index scan returns the ids sorted. The plan under built-in settings reads them as stored.
  test("an evaluation follows neither the planner nor the display settings of the role", async () => {
    await using server = admin("postgres");
    const alter = async (change: (name: string, value: string) => string): Promise<void> => {
      for (const [name, value] of SKEWED_SETTINGS) {
        await server.unsafe(`ALTER ROLE bench_ro ${change(name, value)}`);
      }
    };
    await alter((name, value) => `SET ${name} = '${value}'`);
    const fresh = await createPostgresDialect(lab());
    try {
      const notes = table((await fresh.introspectSchema(DB)).tables, "notes");
      const rows = [3, 1, 2].map((id) => [int(id), { kind: "null" as const }]);
      const sqls = [
        "SELECT id FROM notes WHERE id > 0",
        "SELECT DATE '2020-01-02', INTERVAL '26 hours', 0.1::float8 + 0.2",
      ];
      const ran = await fresh.evalOnSyntheticInstance(
        DB,
        [{ table: notes, rows }],
        sqls,
        QUERY_TIMEOUT_MS,
      );
      const spelled = [
        { kind: "date", value: "2020-01-02" },
        { kind: "text", value: "1 day 02:00:00" },
        { kind: "float", value: 0.1 + 0.2 },
      ];
      const want = [[[int(3)], [int(1)], [int(2)]], [spelled]].map((read) => ({
        value: { rows: read },
      }));
      expect(ran).toMatchObject({ ok: true, value: want });
    } finally {
      await fresh.close();
      await alter((name) => `RESET ${name}`);
    }
  });

  // Six evaluations in six schemas run at once, each on a session of its own. Once they finish,
  // the adapter keeps only a few of those sessions, so a long run does not pile up connections.
  test("evaluations at once each get a session, and few sessions stay open after", async () => {
    await using server = admin("postgres");
    const open = async (): Promise<number> =>
      Number((await server.unsafe<unknown[][]>(OPEN_SESSIONS_SQL).values())[0]?.[0]);
    const kept = (await open()) + IDLE_SESSIONS_KEPT;
    const fresh = await createPostgresDialect(lab());
    try {
      const notes = table(shop().tables, "notes");
      const runs = Array.from({ length: BUSY_EVALUATIONS }, (_, at) => {
        const elsewhere = {
          ...notes,
          schema: `room_${at}`,
          ruleSql: [`SELECT pg_sleep(${HOLD_S})`],
        };
        const sqls = [`SELECT count(*) FROM room_${at}.notes`];
        return fresh.evalOnSyntheticInstance(
          DB,
          [{ table: elsewhere, rows: [] }],
          sqls,
          QUERY_TIMEOUT_MS,
        );
      });
      expect(await Promise.all(runs)).toMatchObject(runs.map(() => ({ ok: true })));
      // A closed session's backend takes a moment to leave pg_stat_activity.
      for (let poll = 0; poll < SETTLE_POLLS && (await open()) > kept; poll += 1) {
        await Bun.sleep(SETTLE_POLL_MS);
      }
      expect(await open()).toBe(kept);
    } finally {
      await fresh.close();
    }
  });

  // Rolled-back tables leave dead catalog rows, and the benchmark server runs no autovacuum.
  test("an adapter vacuums the catalog of a copy that exists before it first uses it", async () => {
    await using copy = admin(`bench_synth_${DB}`);
    const clock = await copy.unsafe<unknown[][]>("SELECT clock_timestamp()::text").values();
    const fresh = await createPostgresDialect(lab());
    try {
      const notes = table((await fresh.introspectSchema(DB)).tables, "notes");
      const instance = [{ table: notes, rows: [] }];
      expect((await fresh.evalOnSyntheticInstance(DB, instance, [], QUERY_TIMEOUT_MS)).ok).toBe(
        true,
      );
    } finally {
      await fresh.close();
    }
    const vacuumed = await copy
      .unsafe<unknown[][]>(
        "SELECT last_vacuum > $1::timestamptz FROM pg_stat_sys_tables WHERE relname = 'pg_attribute'",
        [String(clock[0]?.[0])],
      )
      .values();
    expect([...vacuumed]).toEqual([[true]]);
  });
});
