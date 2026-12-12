import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPostgresAdmin, createPostgresDialect } from "../src/dialects/postgres/index.ts";
import { compareTables } from "../src/grader/compare.ts";
import { generateInstances } from "../src/grader/counterexample.ts";
import * as T from "../src/types.ts";

const CONTAINER = `sqlbench-test-2x-${process.pid}`;
const INIT_SCRIPT = path.resolve(import.meta.dir, "../infra/postgres-init.sql");
const ADMIN_PASSWORD = "admin_test_password";
const RO_PASSWORD = "ro_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const SETUP_TIMEOUT_MS = 120_000;
const INTEGRATION_TEST_TIMEOUT_MS = 20_000;
const BUILD_TIMEOUT_MS = 60_000;
const QUERY_TIMEOUT_MS = 10_000;
const ROOMY_CAPS: T.ExecCaps = { timeoutMs: QUERY_TIMEOUT_MS, maxRows: 1_000, maxBytes: 1_000_000 };
const DOCKER_RUN = [
  ...`docker run -d --pull never --name ${CONTAINER} -p 127.0.0.1::5432 -e`.split(" "),
  "POSTGRES_INITDB_ARGS=--locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C.UTF-8",
  `--volume=${INIT_SCRIPT}:/docker-entrypoint-initdb.d/00-sqlbench-roles.sql:ro`,
  ...`-e POSTGRES_USER=bench_admin -e POSTGRES_PASSWORD=${ADMIN_PASSWORD}`.split(" "),
  ...`-e BENCH_PG_RO_PASSWORD=${RO_PASSWORD} postgres:17 -c shared_buffers=32MB`.split(" "),
  ..."-c max_connections=20 -c autovacuum=off -c track_activities=off".split(" "),
];

// The first seven tables are the setups of the sqleq pairs the grader refuted without their rules.
const FIXTURE_SQL = `
CREATE TABLE positive (id integer PRIMARY KEY, a integer NOT NULL CHECK (a > 0));
CREATE TABLE span (id integer PRIMARY KEY, lo integer NOT NULL, hi integer NOT NULL);
ALTER TABLE span ADD CONSTRAINT ordered CHECK (lo <= hi);
CREATE TABLE keyed (u integer NOT NULL, UNIQUE (u));
CREATE TABLE indexed (id integer NOT NULL, a integer);
CREATE UNIQUE INDEX ON indexed (id);
CREATE TABLE folded (id integer NOT NULL, c text NOT NULL CHECK (c <> '%s'));
CREATE UNIQUE INDEX ON folded (lower(c));
CREATE TABLE pattern (id integer NOT NULL, s text NOT NULL);
CREATE UNIQUE INDEX ON pattern (s text_pattern_ops);
CREATE TABLE single_null (id integer, a integer, UNIQUE NULLS NOT DISTINCT (a));
CREATE TABLE loose (id integer, a integer CHECK (a > 0), UNIQUE (a));
ALTER TABLE loose ADD CONSTRAINT small CHECK (a < 100) NOT VALID;
CREATE TABLE owner (id integer PRIMARY KEY, code integer NOT NULL UNIQUE);
CREATE TABLE pet (id integer PRIMARY KEY, owner_id integer NOT NULL REFERENCES owner (id));
CREATE TABLE partial (id integer NOT NULL, "a b" integer);
CREATE UNIQUE INDEX ON partial (id, ("a b" + 1) DESC) INCLUDE ("a b") WHERE "a b" > 0;
`;

// Neither the primary key, nor the CHECK that was never validated, nor a table name appears.
const RULES = {
  folded: ["ALTER TABLE %s ADD CHECK ((c <> '%s'::text))", "CREATE UNIQUE INDEX ON %s (lower(c))"],
  indexed: ["CREATE UNIQUE INDEX ON %s (id)"],
  keyed: ["CREATE UNIQUE INDEX ON %s (u)"],
  loose: ["ALTER TABLE %s ADD CHECK ((a > 0))", "CREATE UNIQUE INDEX ON %s (a)"],
  owner: ["CREATE UNIQUE INDEX ON %s (code)"],
  partial: ['CREATE UNIQUE INDEX ON %s (id, ("a b" + 1)) WHERE "a b" > 0'],
  pattern: ["CREATE UNIQUE INDEX ON %s (s pg_catalog.text_pattern_ops)"],
  pet: [],
  positive: ["ALTER TABLE %s ADD CHECK ((a > 0))"],
  single_null: ["CREATE UNIQUE INDEX ON %s (a) NULLS NOT DISTINCT"],
  span: ["ALTER TABLE %s ADD CHECK ((lo <= hi))"],
};

const INTERVALS = [
  ..."1 day,24 hours,25 hours,1 mon,30 days,1 year,360 days,-1 day,-24 hours,0".split(","),
  ..."1 mon -1 hour,29 days 23 hours,-2 years 1 day,1 day -24 hours,0.5 seconds".split(","),
  "1 year 2 mons 3 days 04:05:06.789",
  "-1 mons +3 days -04:05:06.5",
];

type Evaluator = Pick<T.DialectAdapter, "evalOnSyntheticInstance">;

setDefaultTimeout(INTEGRATION_TEST_TIMEOUT_MS);

function sh(argv: readonly string[]): string {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...argv], { stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${exitCode}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

function dbId(raw: string): T.DbId {
  if (!T.isDbId(raw)) throw new Error(`invalid db id ${raw}`);
  return raw;
}
const DB = dbId("bench_rules");

// "1,5 2,~ 3,Ab" is three rows. Digits make an integer cell, ~ is NULL, and the rest is text.
function rowsOf(spec: string): T.CanonicalRow[] {
  const cell = (item: string): T.CanonicalValue => {
    if (item === "~") return { kind: "null" };
    return /^-?\d+$/.test(item) ? { kind: "int", value: item } : { kind: "text", value: item };
  };
  return spec === "" ? [] : spec.split(" ").map((row) => row.split(",").map(cell));
}

const text = (value: T.CanonicalValue | undefined): unknown =>
  value === undefined || value.kind === "null" ? null : value.value;

describe("synthetic instances on postgres:17", () => {
  let fixtureDir = "";
  let adapter: T.DialectAdapter | null = null;
  let catalog: T.SchemaCatalog | null = null;

  const live = (): T.DialectAdapter => {
    if (adapter === null) throw new Error("integration setup did not finish");
    return adapter;
  };
  const table = (name: string): T.TableSchema => {
    const found = catalog?.tables.find((candidate) => candidate.name === name);
    if (found === undefined) throw new Error(`no table ${name} in the catalog`);
    return found;
  };
  // The loader as it was before tables carried rules.
  const withoutRules: Evaluator = {
    evalOnSyntheticInstance: (instance, sqls, timeoutMs) => {
      const bare = instance.map((entry) => ({ ...entry, table: { ...entry.table, ruleSql: [] } }));
      return live().evalOnSyntheticInstance(bare, sqls, timeoutMs);
    },
  };

  async function parsed(sql: string): Promise<{ sql: string; ast: T.SqlAstInfo }> {
    const ast = await live().parseAndValidateSelect(sql);
    if (!ast.ok) throw new Error(`${sql} was rejected: ${ast.error.message}`);
    return { sql, ast: ast.value };
  }

  // One entry per instance the grader generates for the pair: whether both queries agree on it.
  async function agreements(evaluator: Evaluator, sqls: readonly [string, string]) {
    if (catalog === null) throw new Error("integration setup did not finish");
    const [gold, candidate] = [await parsed(sqls[0]), await parsed(sqls[1])];
    const verdicts: boolean[] = [];
    for (const instance of generateInstances({ catalog, golds: [gold], candidate })) {
      const run = await evaluator.evalOnSyntheticInstance(instance, sqls, QUERY_TIMEOUT_MS);
      if (!run.ok) throw new Error(`the instance did not load: ${run.error.message}`);
      const [expected, actual] = run.value;
      if (expected?.ok !== true || actual?.ok !== true) throw new Error("a query failed");
      const { orderByKeys } = gold.ast;
      verdicts.push(compareTables(expected.value, actual.value, { orderByKeys }).strictEx);
    }
    return verdicts;
  }

  beforeAll(async () => {
    sh(DOCKER_RUN);
    const hostPort = sh(["docker", "port", CONTAINER, "5432"]).split("\n")[0] ?? "";
    const adminUrl = `postgres://bench_admin:${ADMIN_PASSWORD}@${hostPort}/postgres`;
    const readOnlyUrl = `postgres://bench_ro:${RO_PASSWORD}@${hostPort}/postgres`;
    // The entrypoint runs the init script on a server without TCP, so TCP means the roles exist.
    const deadline = Bun.nanoseconds() + CONTAINER_READY_TIMEOUT_MS * 1_000_000;
    while (Bun.spawnSync(["docker", "exec", CONTAINER, "pg_isready", "-h", "localhost"]).exitCode) {
      if (Bun.nanoseconds() > deadline) throw new Error(`${CONTAINER} never accepted TCP`);
      await Bun.sleep(READY_POLL_INTERVAL_MS);
    }
    fixtureDir = await mkdtemp(path.join(tmpdir(), "sqlbench-2x-"));
    const script = path.join(fixtureDir, "fixture.sql");
    await writeFile(script, FIXTURE_SQL);
    const admin = createPostgresAdmin({ adminUrl, readOnlyUrl });
    const built = await admin.buildDatabase(DB, [script], BUILD_TIMEOUT_MS);
    await admin.close();
    if (!built.ok) throw new Error(`buildDatabase failed: ${built.error.message}`);
    adapter = await createPostgresDialect({ adminUrl, readOnlyUrl });
    catalog = await adapter.introspectSchema(DB);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await adapter?.close();
    sh(["docker", "rm", "-f", CONTAINER]);
    if (fixtureDir !== "") await rm(fixtureDir, { recursive: true, force: true });
  });

  test("introspectSchema renders each CHECK and unique rule as a statement for any table", () => {
    const rules = catalog?.tables.map((entry) => [entry.name, entry.ruleSql] as const);
    expect(Object.fromEntries(rules ?? [])).toEqual(RULES);
  });

  test.each([
    ["a column CHECK", "SELECT id FROM positive WHERE a > 0", "SELECT id FROM positive"],
    ["a table CHECK", "SELECT id FROM span WHERE lo <= hi", "SELECT id FROM span"],
    ["a unique constraint", "SELECT u FROM keyed", "SELECT DISTINCT u FROM keyed"],
    ["a unique index", "SELECT id FROM indexed", "SELECT DISTINCT id FROM indexed"],
    ["an expression unique index", "SELECT c FROM folded", "SELECT DISTINCT c FROM folded"],
    ["an opclass unique index", "SELECT s FROM pattern", "SELECT DISTINCT s FROM pattern"],
    [
      "UNIQUE NULLS NOT DISTINCT",
      "SELECT a FROM single_null",
      "SELECT DISTINCT a FROM single_null",
    ],
  ])("under %s, %p and %p agree on every instance", async (_rule, gold, candidate) => {
    const ruled = await agreements(live(), [gold, candidate]);
    expect(ruled.length).toBeGreaterThan(0);
    expect(ruled).not.toContain(false);
    expect(await agreements(withoutRules, [gold, candidate])).toContain(false);
  });

  // A CHECK passes a NULL, a plain unique index repeats NULLs, and a partial one binds only the
  // rows its predicate covers. Of two rows that collide, the smaller stays wherever it stands.
  test.each([
    ["positive", "1,5 2,0 3,-1 4,5 5,~", "1,5 4,5"],
    ["loose", "1,~ 2,~ 4,7 3,7 5,0 6,500", "1,~ 2,~ 3,7 6,500"],
    ["single_null", "2,~ 1,~ 3,7 4,7", "1,~ 3,7"],
    ["folded", "1,Ab 2,aB 3,c 4,%s", "1,Ab 3,c"],
    ["partial", "1,0 1,0 1,5 1,5 1,6", "1,0 1,0 1,5 1,6"],
    ["span", "1,3,2 2,9,0", ""],
  ])("%s takes rows %p and keeps %p", async (name, rows, kept) => {
    const instance = [{ table: table(name), rows: rowsOf(rows) }];
    const sql = `SELECT * FROM ${name} ORDER BY 1, 2`;
    const result = await live().evalOnSyntheticInstance(instance, [sql], QUERY_TIMEOUT_MS);
    expect(result).toMatchObject({
      ok: true,
      value: [{ ok: true, value: { rows: rowsOf(kept) } }],
    });
  });

  // An owner that repeats another's code is left out, and a pet must not outlive its owner. The
  // admin role declares that foreign key, and the read-only role must be back for the queries.
  test("a row whose foreign key points at a row that was left out is left out too", async () => {
    const instance = [
      { table: table("owner"), rows: rowsOf("1,7 2,7") },
      { table: table("pet"), rows: rowsOf("1,1 2,2") },
    ];
    const sqls = ["SELECT * FROM pet", "SELECT current_user"];
    const result = await live().evalOnSyntheticInstance(instance, sqls, QUERY_TIMEOUT_MS);
    const want = [rowsOf("1,1"), rowsOf("bench_ro")].map((rows) => ({ ok: true, value: { rows } }));
    expect(result).toMatchObject({ ok: true, value: want });
    const join = "SELECT pet.id FROM pet JOIN owner ON owner.id = pet.owner_id";
    const ruled = await agreements(live(), [join, "SELECT id FROM pet"]);
    expect(ruled.length).toBeGreaterThan(0);
    expect(ruled).not.toContain(false);
  });

  // The grader loads a refuting instance again with every table's rows reversed, to see whether
  // row order alone moves the gold result. Both loads must hold the same rows, mirrored on disk.
  test("an instance and its row-reversed copy keep the same rows in mirrored order", async () => {
    // visit points at an owner table in another schema, so no owner in this instance binds it.
    const elsewhere = table("pet").foreignKeys.map((key) => ({ ...key, refSchema: "branch" }));
    const instance = [
      { table: table("indexed"), rows: rowsOf("1,10 2,20 1,10 3,30 1,5 2,7") },
      { table: table("owner"), rows: rowsOf("1,7 2,7 3,8") },
      { table: table("pet"), rows: rowsOf("1,1 2,2 3,3 4,2") },
      {
        table: { ...table("pet"), name: "visit", foreignKeys: elsewhere },
        rows: rowsOf("1,9 2,2"),
      },
    ];
    const sqls = instance.map(({ table: t }) => `SELECT * FROM ${t.name} ORDER BY ctid`);
    const stored = async (loaded: T.SyntheticInstance): Promise<(readonly T.CanonicalRow[])[]> => {
      const run = await live().evalOnSyntheticInstance(loaded, sqls, QUERY_TIMEOUT_MS);
      if (!run.ok) throw new Error(`the instance did not load: ${run.error.message}`);
      return run.value.map((result) => {
        if (!result.ok) throw new Error(`a query failed: ${result.error.message}`);
        return result.value.rows;
      });
    };
    const forward = await stored(instance);
    const kept = ["1,10 2,20 3,30", "1,7 3,8", "1,1 3,3", "1,9 2,2"];
    expect(forward).toEqual(kept.map(rowsOf));
    const reversed = instance.map((entry) => ({ ...entry, rows: entry.rows.toReversed() }));
    expect(await stored(reversed)).toEqual(forward.map((rows) => rows.toReversed()));
  });

  // The first rule needs a function only the source database has. The second reads a server file,
  // which the admin role may do and the read-only role that inserts the rows may not.
  test.each([
    ["ALTER TABLE %s ADD CHECK (only_in_the_source(a))", "catalog"],
    ["ALTER TABLE %s ADD CHECK (length(pg_read_file('/etc/hostname')) > a)", "rejected"],
  ])("an instance whose rule %p cannot apply is invalid", async (rule, kind) => {
    const ruled = { ...table("indexed"), ruleSql: [rule] };
    const instance = [{ table: ruled, rows: rowsOf("1,2") }];
    const sqls = ["SELECT id FROM indexed"];
    const result = await live().evalOnSyntheticInstance(instance, sqls, QUERY_TIMEOUT_MS);
    expect(result).toMatchObject({ ok: false, error: { kind } });
  });

  test("interval cells are equal exactly when PostgreSQL says the intervals are", async () => {
    const values = INTERVALS.map((value) => `('${value}')`).join(", ");
    const sql = `WITH i (v) AS (VALUES ${values})
      SELECT a.v, b.v, a.v::interval, b.v::interval, a.v::interval = b.v::interval,
        justify_interval(a.v::interval)::text FROM i a, i b`;
    const read = await live().executeReadOnly(DB, sql, ROOMY_CAPS);
    if (!read.ok) throw new Error(`${sql} failed: ${read.error.message}`);
    const rows = read.value.table.rows.map((row) => row.map(text));
    const pairs = (equal: (row: unknown[]) => boolean): string[] =>
      rows.filter(equal).map(([left, right]) => `${String(left)} = ${String(right)}`);
    const serverEqual = pairs((row) => row[4] === true);
    expect(pairs((row) => row[2] === row[3])).toEqual(serverEqual);
    expect(serverEqual).toContain("1 day = 24 hours");
    expect(serverEqual).toContain("1 mon = 30 days");
    expect(serverEqual).not.toContain("1 day = 25 hours");
    expect(rows.map((row) => row[2])).toEqual(rows.map((row) => row[5]));
  });
});
