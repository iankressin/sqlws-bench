import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SQL } from "bun";
import { FETCH_BATCH_ROWS, fetchCapped } from "../src/dialects/postgres/driver.ts";
import { createPostgresAdmin, createPostgresDialect } from "../src/dialects/postgres/index.ts";
import { parseAndValidateSelect } from "../src/dialects/postgres/parser.ts";
import type * as T from "../src/types.ts";
import { isDbId } from "../src/types.ts";

const CONTAINER = `sqlbench-test-1a-postgres-${process.pid}`;
const INIT_SCRIPT = path.resolve(import.meta.dir, "../infra/postgres-init.sql");
const ADMIN_PASSWORD = "admin_test_password";
const RO_PASSWORD = "ro_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const SETUP_TIMEOUT_MS = 120_000;
const INTEGRATION_TEST_TIMEOUT_MS = 20_000;
const BUILD_TIMEOUT_MS = 60_000;
const QUERY_TIMEOUT_MS = 10_000;
const SHORT_TIMEOUT_MS = 200;
const ENDLESS_SQL = "SELECT count(*) FROM generate_series(1, 1e5) a, generate_series(1, 1e5) b";
const TENS_OF_MS_SQL = "SELECT count(*) FROM generate_series(1, 1000) a, generate_series(1, 300) b";
const INTROSPECTION_SQL = `SELECT oid::regprocedure::text FROM pg_proc
  WHERE proname ~ '^pg_stat_get_(activity$|backend_)'
    AND has_function_privilege('bench_ro', oid, 'EXECUTE')`;
const LEFTOVERS_SQL = "SELECT count(*)::int FROM pg_namespace WHERE nspname LIKE 'bench_synth%'";
const ROOMY_CAPS: T.ExecCaps = { timeoutMs: QUERY_TIMEOUT_MS, maxRows: 1_000, maxBytes: 1_000_000 };
const BOOK_ROWS = 20_000;
const DOCKER_RUN = [
  ...`docker run -d --pull never --name ${CONTAINER} -p 127.0.0.1::5432`.split(" "),
  ...`-e POSTGRES_USER=bench_admin -e POSTGRES_PASSWORD=${ADMIN_PASSWORD}`.split(" "),
  ...`-e BENCH_PG_RO_PASSWORD=${RO_PASSWORD} -e`.split(" "),
  "POSTGRES_INITDB_ARGS=--locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C.UTF-8",
  `--volume=${INIT_SCRIPT}:/docker-entrypoint-initdb.d/00-sqlbench-roles.sql:ro`,
  ..."postgres:17 -c shared_buffers=32MB -c max_connections=20 -c autovacuum=off".split(" "),
  ..."-c track_activities=off".split(" "),
];

setDefaultTimeout(INTEGRATION_TEST_TIMEOUT_MS);

function dbId(raw: string): T.DbId {
  if (!isDbId(raw)) throw new Error(`invalid db id ${raw}`);
  return raw;
}
const DB = dbId("bench_fixture");

async function sh(argv: readonly string[]): Promise<string> {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`${argv.join(" ")} exited ${code}: ${stderr}`);
  return stdout.trim();
}

async function accepted(sql: string): Promise<T.SqlAstInfo> {
  const result = await parseAndValidateSelect(sql);
  if (!result.ok) throw new Error(`${sql} was rejected: ${result.error.message}`);
  return result.value;
}

test("ORDER BY keys resolve to output positions by number, alias, and expression", async () => {
  const info = await accepted(
    "SELECT a.x AS k, count(*) AS n, name FROM s.t a GROUP BY 1, 3 ORDER BY 2 DESC, k, name NULLS FIRST, count(*) DESC NULLS LAST, a.y",
  );
  expect(info.orderByKeys).toEqual([
    { outputIndex: 1, descending: true, nullsFirst: true },
    { outputIndex: 0, descending: false, nullsFirst: false },
    { outputIndex: 2, descending: false, nullsFirst: true },
    { outputIndex: 1, descending: true, nullsFirst: false },
    { outputIndex: null, descending: false, nullsFirst: false },
  ]);
  expect(info.hasLimit).toBe(false);
  expect((await accepted("SELECT *, x AS k FROM t ORDER BY 1, k")).orderByKeys).toEqual([
    { outputIndex: 0, descending: false, nullsFirst: false },
    { outputIndex: null, descending: false, nullsFirst: false },
  ]);
  const union = await accepted("SELECT a FROM t UNION SELECT b FROM u ORDER BY a DESC LIMIT 3");
  expect(union).toMatchObject({
    tables: ["t", "u"],
    orderByKeys: [{ outputIndex: 0, descending: true, nullsFirst: true }],
    hasLimit: true,
    features: ["set_op"],
  });
});

test("literals carry their clause and the column they are compared with", async () => {
  const info = await accepted(
    "SELECT name, 'x' AS tag, 0 FROM author WHERE aid IN (3, 7) AND score > 1.5 AND bio IS NULL AND alive = true AND big = 9007199254740993 LIMIT 10",
  );
  expect(info.literals).toEqual([
    { kind: "string", text: "x", context: "projection", column: null },
    { kind: "integer", text: "0", context: "projection", column: null },
    { kind: "integer", text: "3", context: "predicate", column: "aid" },
    { kind: "integer", text: "7", context: "predicate", column: "aid" },
    { kind: "decimal", text: "1.5", context: "predicate", column: "score" },
    { kind: "boolean", text: "true", context: "predicate", column: "alive" },
    { kind: "integer", text: "9007199254740993", context: "predicate", column: "big" },
    { kind: "integer", text: "10", context: "limit", column: null },
  ]);
});

test.each([
  ["SELECT 1 FROM a JOIN b ON true JOIN c ON true, d", ["joins>=3"], ["a", "b", "c", "d"]],
  ["SELECT 1 FROM a JOIN b ON true, c", [], ["a", "b", "c"]],
  [
    "WITH c AS (SELECT id, row_number() OVER (PARTITION BY g ORDER BY id) AS rn FROM t) SELECT * FROM c WHERE rn = 1",
    ["window", "cte"],
    ["t"],
  ],
  ["SELECT * FROM t WHERE EXISTS (SELECT 1 FROM public.u)", ["subquery"], ["public.u", "t"]],
  ["SELECT sum(CASE WHEN ok THEN 1 ELSE 0 END), x / y FROM t", ["case_agg", "ratio_div"], ["t"]],
  [
    "SELECT count(*) FILTER (WHERE ok), coalesce(CASE WHEN ok THEN 1 END, 0) FROM t",
    ["case_agg"],
    ["t"],
  ],
])("features of %p", async (sql, features, tables) => {
  expect(await accepted(sql)).toMatchObject({ features, tables });
});

// The first line drops the template1 default privileges, so only buildDatabase grants SELECT.
const FIXTURE_SQL = `
ALTER DEFAULT PRIVILEGES FOR ROLE bench_admin REVOKE SELECT ON TABLES FROM bench_ro;
CREATE TABLE author (aid integer PRIMARY KEY, name text NOT NULL, genre text, joined timestamptz);
COMMENT ON TABLE author IS 'One row per author.';
COMMENT ON COLUMN author.genre IS 'Primary genre.';
CREATE TABLE book (bid bigint PRIMARY KEY, aid integer NOT NULL REFERENCES author (aid),
  title text NOT NULL, price numeric(10, 2));
COPY author (aid, name, genre, joined) FROM stdin;
1\tAnn\tpoetry\t2020-01-02 03:04:05.123456+00
2\tBo\t\\N\t\\N
\\.
INSERT INTO author SELECT g, 'author ' || g, (ARRAY['poetry', 'drama', 'essay'])[g % 3 + 1], NULL
  FROM generate_series(10, 300) g;
INSERT INTO book SELECT g, 10 + g % 291, 'title ' || g, g * 1.5 FROM generate_series(1, ${BOOK_ROWS}) g;
`;

describe("postgres:17 integration", () => {
  let fixtureDir = "";
  let adminUrl = "";
  let roDbUrl = "";
  let adapter: T.DialectAdapter | null = null;

  const live = (): T.DialectAdapter => {
    if (adapter === null) throw new Error("integration setup did not finish");
    return adapter;
  };
  const query = async (sql: string, caps: T.ExecCaps = ROOMY_CAPS): Promise<T.QueryResult> => {
    const result = await live().executeReadOnly(DB, sql, caps);
    if (!result.ok) throw new Error(`${sql} failed: ${result.error.message}`);
    return result.value;
  };

  beforeAll(async () => {
    await sh(DOCKER_RUN);
    const hostPort = (await sh(["docker", "port", CONTAINER, "5432"])).split("\n")[0] ?? "";
    adminUrl = `postgres://bench_admin:${ADMIN_PASSWORD}@${hostPort}/postgres`;
    const readOnlyUrl = `postgres://bench_ro:${RO_PASSWORD}@${hostPort}/postgres`;
    roDbUrl = `postgres://bench_ro:${RO_PASSWORD}@${hostPort}/${DB}`;
    const deadline = Bun.nanoseconds() + CONTAINER_READY_TIMEOUT_MS * 1_000_000;
    for (;;) {
      await using probe = new SQL({ url: readOnlyUrl, max: 1 });
      const reply = await probe.unsafe<unknown[]>("SELECT 1").catch(() => null);
      if (reply !== null) break;
      if (Bun.nanoseconds() > deadline) throw new Error(`${CONTAINER} never accepted bench_ro`);
      await Bun.sleep(READY_POLL_INTERVAL_MS);
    }
    fixtureDir = await mkdtemp(path.join(tmpdir(), "sqlbench-1a-"));
    const script = path.join(fixtureDir, "fixture.sql");
    await writeFile(script, FIXTURE_SQL);
    const admin = createPostgresAdmin({ adminUrl, readOnlyUrl });
    await admin.buildDatabase(DB, [script], BUILD_TIMEOUT_MS);
    const built = await admin.buildDatabase(DB, [script], BUILD_TIMEOUT_MS);
    await admin.close();
    if (!built.ok) throw new Error(`buildDatabase failed: ${built.error.message}`);
    adapter = await createPostgresDialect({ adminUrl, readOnlyUrl });
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await adapter?.close();
    await sh(["docker", "rm", "-f", CONTAINER]);
    if (fixtureDir !== "") await rm(fixtureDir, { recursive: true, force: true });
  });

  test.each([
    ["SELECT 1; COMMIT; DELETE FROM book", "not_single_select"],
    ["DROP TABLE x", "not_single_select"],
    ["", "syntax"],
    ["SELEC 1", "syntax"],
    ["SELECT * INTO t FROM a", "writes_or_locks"],
    ["SELECT 1 INTO t UNION SELECT 2", "writes_or_locks"],
    ["SELECT * FROM (SELECT * FROM a FOR SHARE) s", "writes_or_locks"],
    ["SELECT * FROM a FOR UPDATE", "writes_or_locks"],
    ["WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d", "writes_or_locks"],
    ["SELECT pg_catalog.PG_SLEEP_FOR('1s')", "forbidden_function"],
    ["SELECT JSON_VALUE(pg_read_file('/etc/passwd')::jsonb, '$')", "forbidden_function"],
    ["SELECT pg_ls_dir('.')", "forbidden_function"],
    ["SELECT dblink_exec('db', 'x')", "forbidden_function"],
    ["SELECT lo_import('/x')", "forbidden_function"],
    ["SELECT query_to_xml('select 1', true, true, '')", "forbidden_function"],
    ["SELECT set_config('role', 'none', true)", "forbidden_function"],
    ["SELECT query FROM pg_stat_activity", "forbidden_function"],
    ["SELECT * FROM pg_catalog.pg_stat_statements", "forbidden_function"],
    ["SELECT * FROM pg_stat_get_activity(NULL)", "forbidden_function"],
    ["SELECT pg_stat_get_backend_activity(1)", "forbidden_function"],
    ["SELECT schema_to_xml_and_xmlschema('public', true, true, '')", "forbidden_function"],
    ["SELECT database_to_xmlschema(true, true, '')", "forbidden_function"],
    ["SELECT * FROM ts_stat('SELECT 1')", "forbidden_function"],
    ["SELECT ts_rewrite('a'::tsquery, 'SELECT 1')", "forbidden_function"],
    ["SELECT pg_file_write('x', 'y', false)", "forbidden_function"],
    ["WITH c AS (SELECT 1) SELECT * FROM c ORDER BY 1 LIMIT ALL", "accepted"],
  ])("%p gets verdict %p from the parser and every execution path", async (sql, reason) => {
    const verdict = await parseAndValidateSelect(sql);
    expect(verdict.ok ? "accepted" : verdict.error.reason).toBe(reason);
    const db = live();
    const profile = { warmupRuns: 0, measuredRuns: 1, timeoutMs: QUERY_TIMEOUT_MS };
    const outcomes = await Promise.all([
      db.executeReadOnly(DB, sql, ROOMY_CAPS),
      db.explainOnly(DB, sql, QUERY_TIMEOUT_MS),
      db.profileEfficiency(DB, sql, profile),
      db.evalOnSyntheticInstance([], [sql], QUERY_TIMEOUT_MS).then((r) => (r.ok ? r.value[0] : r)),
    ]);
    const got = outcomes.map((o) => (o?.ok ? "accepted" : [o?.error.kind, o?.error.message]));
    const kind = reason === "syntax" ? reason : "rejected";
    const want = verdict.ok ? "accepted" : [kind, verdict.error.message];
    expect(got).toEqual([want, want, want, want]);
  });

  test("bench_ro reads tables but cannot write, create, or see other sessions", async () => {
    await using ro = new SQL({ url: roDbUrl, max: 1 });
    const sqlState = (statement: string): Promise<string | undefined> =>
      ro
        .begin("read write", (tx) => tx.unsafe(statement))
        .then(
          () => "succeeded",
          (error: unknown) => (error instanceof SQL.PostgresError ? error.errno : "no sqlstate"),
        );
    expect(await ro.unsafe("SELECT count(*)::int AS n FROM author").values()).toEqual([[293]]);
    expect(await sqlState("INSERT INTO author (aid, name) VALUES (999, 'x')")).toBe("42501");
    expect(await sqlState("CREATE TEMP TABLE scratch (a int)")).toBe("42501");
    expect(await sqlState("CREATE TABLE public.scratch (a int)")).toBe("42501");
    expect(await sqlState("SELECT count(*) FROM pg_stat_activity")).toBe("42501");
    expect(await ro.unsafe(INTROSPECTION_SQL).values()).toEqual([]);
  });

  test("wire values keep duplicate names, exact numbers, NULL, and UTC microseconds", async () => {
    const { table, truncated } = await query(`SELECT 1 AS id, 2 AS id,
      9007199254740993::bigint AS big, 0.1234567890123456789012345::numeric AS exact,
      2.500::numeric AS trimmed, NULL::text AS nothing, ''::text AS empty, 0 AS zero,
      '2020-01-02 03:04:05.123456+02'::timestamptz AS ts, '1969-12-31 23:59:59.5'::timestamp AS early,
      DATE '2024-02-29' AS day, '\\x0aff'::bytea AS raw, '{"b": 1, "a": [true, null]}'::json AS doc,
      0.1::float8 AS approx, true AS yes`);
    const micros = BigInt(Date.UTC(2020, 0, 2, 1, 4, 5)) * 1_000n + 123_456n;
    const expected: [string, T.CanonicalValue][] = [
      ["id", { kind: "int", value: "1" }],
      ["id", { kind: "int", value: "2" }],
      ["big", { kind: "int", value: "9007199254740993" }],
      ["exact", { kind: "decimal", value: "0.1234567890123456789012345" }],
      ["trimmed", { kind: "decimal", value: "2.5" }],
      ["nothing", { kind: "null" }],
      ["empty", { kind: "text", value: "" }],
      ["zero", { kind: "int", value: "0" }],
      ["ts", { kind: "timestamp_utc", value: micros.toString() }],
      ["early", { kind: "timestamp_utc", value: "-500000" }],
      ["day", { kind: "date", value: "2024-02-29" }],
      ["raw", { kind: "bytes", value: "0aff" }],
      ["doc", { kind: "json", value: '{"a":[true,null],"b":1}' }],
      ["approx", { kind: "float", value: 0.1 }],
      ["yes", { kind: "bool", value: true }],
    ];
    // The NULL cell still sits in a text column.
    const kinds = expected.map(([name, value]) => ({
      name,
      kind: value.kind === "null" ? "text" : value.kind,
    }));
    expect(table.columns).toEqual(kinds);
    expect(table.rows).toEqual([expected.map(([, value]) => value)]);
    expect(truncated).toBe(false);
  });

  test("a statement past its timeout, or a profile past its budget, returns a timeout", async () => {
    const caps = { ...ROOMY_CAPS, timeoutMs: SHORT_TIMEOUT_MS };
    const slow = await live().executeReadOnly(DB, ENDLESS_SQL, caps);
    expect(slow).toMatchObject({ ok: false, error: { kind: "timeout" } });
    // Each run fits the budget alone, but 41 runs do not, so the budget must cover them all.
    const options = { warmupRuns: 1, measuredRuns: 40, timeoutMs: SHORT_TIMEOUT_MS };
    const startNs = Bun.nanoseconds();
    const profile = await live().profileEfficiency(DB, TENS_OF_MS_SQL, options);
    const wallMs = (Bun.nanoseconds() - startNs) / 1_000_000;
    expect(profile).toMatchObject({ ok: false, error: { kind: "timeout" } });
    expect(wallMs).toBeGreaterThanOrEqual(SHORT_TIMEOUT_MS);
    expect(wallMs).toBeLessThan(2 * SHORT_TIMEOUT_MS);
  });

  test("row and byte caps truncate and say so", async () => {
    const sql = "SELECT g FROM generate_series(1, 100) g ORDER BY g";
    const rowCapped = await query(sql, { ...ROOMY_CAPS, maxRows: 10 });
    expect([rowCapped.table.rows.length, rowCapped.truncated]).toEqual([10, true]);
    const exact = await query(sql, { ...ROOMY_CAPS, maxRows: 100 });
    expect([exact.table.rows.length, exact.truncated]).toEqual([100, false]);
    const byteCapped = await query(sql, { ...ROOMY_CAPS, maxBytes: 20 });
    expect([byteCapped.table.rows.length, byteCapped.truncated]).toEqual([14, true]);
    expect(byteCapped.table.rows.at(-1)).toEqual([{ kind: "int", value: "14" }]);
    await using ro = new SQL({ url: roDbUrl, max: 1 });
    const wide = await ro.begin("read only", async (tx) => {
      const wideSql = "SELECT repeat('x', 1000) FROM generate_series(1, 50)";
      const capped = await fetchCapped(tx, wideSql, { maxRows: 1_000, maxBytes: 500 });
      const unread = await tx.unsafe<unknown[]>("MOVE FORWARD ALL FROM bench_rows");
      return [capped.table.rows.length, capped.truncated, unread.count];
    });
    // Every row alone passes maxBytes, so the host must stop after one batch, not maxRows + 1.
    expect(wide).toEqual([0, true, 50 - FETCH_BATCH_ROWS]);
  });

  test("EXPLAIN BUFFERS reports the same nonzero page count on every profile", async () => {
    const sql = "SELECT aid, sum(price) FROM book GROUP BY aid";
    const options = { warmupRuns: 1, measuredRuns: 3, timeoutMs: QUERY_TIMEOUT_MS };
    const first = await live().profileEfficiency(DB, sql, options);
    const second = await live().profileEfficiency(DB, sql, options);
    if (!first.ok || !second.ok) throw new Error("profileEfficiency failed");
    expect(first.value.logicalWork).toBeGreaterThanOrEqual(1);
    expect(second.value.logicalWork).toBe(first.value.logicalWork);
    expect(first.value).toMatchObject({
      workUnit: "pages_8kb",
      diskSpill: false,
      planWarnings: [],
    });
    const crossSql = "SELECT count(*) FROM author a, author b";
    const cross = await live().profileEfficiency(DB, crossSql, options);
    expect(cross).toMatchObject({ ok: true, value: { planWarnings: ["cartesian_nested_loop"] } });
    const plan = await live().explainOnly(DB, sql, QUERY_TIMEOUT_MS);
    expect(plan.ok && plan.value.planSummary).toContain("Seq Scan on book");
  });

  test("introspectSchema reports keys, comments, NOT NULL, and low-cardinality values", async () => {
    const catalog = await live().introspectSchema(DB);
    expect(catalog.tables.map((t) => `${t.schema}.${t.name}`).join()).toBe(
      "public.author,public.book",
    );
    const [author, book] = catalog.tables;
    expect(author).toMatchObject({ comment: "One row per author.", primaryKey: ["aid"] });
    expect(author?.columns.find((c) => c.name === "genre")).toEqual({
      name: "genre",
      sqlType: "text",
      kind: "text",
      notNull: false,
      comment: "Primary genre.",
      enumValues: ["drama", "essay", "poetry"],
    });
    expect(book?.columns.map((c) => [c.name, c.sqlType, c.kind, c.notNull])).toEqual([
      ["bid", "bigint", "int", true],
      ["aid", "integer", "int", true],
      ["title", "text", "text", true],
      ["price", "numeric(10,2)", "decimal", false],
    ]);
    expect(book?.foreignKeys).toEqual([
      { columns: ["aid"], refSchema: "public", refTable: "author", refColumns: ["aid"] },
    ]);
    expect(catalog.ddl).toContain("-- One row per author.\nCREATE TABLE public.author (");
    expect(catalog.ddl).toContain("  genre text, -- Primary genre.; values: drama, essay, poetry");
    expect(catalog.ddl).toContain("FOREIGN KEY (aid) REFERENCES public.author (aid)");
  });

  test("synthetic evaluation runs each query read-only and leaves nothing behind", async () => {
    const [author] = (await live().introspectSchema(DB)).tables;
    if (author === undefined) throw new Error("author table missing");
    const row = (aid: string, genre: T.CanonicalValue): T.CanonicalRow => [
      { kind: "int", value: aid },
      { kind: "text", value: `n${aid}` },
      genre,
      { kind: "timestamp_utc", value: "1577927045123456" },
    ];
    const poetry: T.CanonicalValue = { kind: "text", value: "poetry" };
    const instance: T.SyntheticInstance = [
      { table: author, rows: [row("1", poetry), row("2", poetry), row("3", { kind: "null" })] },
    ];
    const sqls = [
      "SELECT genre, count(*) AS n, max(joined) FROM author GROUP BY genre ORDER BY genre",
      "SELECT * FROM book",
      "SELECT current_user",
    ];
    const result = await live().evalOnSyntheticInstance(instance, sqls, QUERY_TIMEOUT_MS);
    if (!result.ok) throw new Error(`synthetic setup failed: ${result.error.message}`);
    const ts: T.CanonicalValue = { kind: "timestamp_utc", value: "1577927045123456" };
    expect(result.value[0]).toMatchObject({
      ok: true,
      value: {
        rows: [
          [poetry, { kind: "int", value: "2" }, ts],
          [{ kind: "null" }, { kind: "int", value: "1" }, ts],
        ],
      },
    });
    expect(result.value[1]).toMatchObject({ ok: false, error: { kind: "catalog" } });
    expect(result.value[2]).toMatchObject({ ok: true, value: { rows: [[{ value: "bench_ro" }]] } });
    await using admin = new SQL({ url: adminUrl, max: 1 });
    const leftovers = await admin.unsafe<unknown[][]>(LEFTOVERS_SQL).values();
    expect([...leftovers]).toEqual([[0]]);
    // Synthetic queries run as bench_ro in this database, so it needs the same revokes.
    expect(await admin.unsafe(INTROSPECTION_SQL).values()).toEqual([]);
  });

  test.each([
    ["timestamp(3) with time zone", "built"],
    ["character varying(20)[]", "built"],
    ['"pg_catalog".int4', "built"],
    ["int) , x int", "rejected"],
    ["text; DROP TABLE author", "rejected"],
    ['"evil"."t"(1)', "rejected"],
    ["numeric(1)(2)", "rejected"],
  ])("synthetic evaluation of a %p column is %p", async (sqlType, verdict) => {
    const [author] = (await live().introspectSchema(DB)).tables;
    if (author === undefined) throw new Error("author table missing");
    const columns = author.columns.slice(0, 1).map((aid) => ({ ...aid, sqlType }));
    const instance = [{ table: { ...author, columns }, rows: [] }];
    const result = await live().evalOnSyntheticInstance(instance, [], QUERY_TIMEOUT_MS);
    const message = `Column author.aid has unsupported type ${JSON.stringify(sqlType)}.`;
    const rejected = { ok: false, error: { kind: "rejected", message } };
    expect(result).toMatchObject(verdict === "built" ? { ok: true, value: [] } : rejected);
  });
});
