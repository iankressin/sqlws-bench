import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { jsonField, jsonString, quoteIdent } from "../src/corpus/manifest.ts";
import { gateScript } from "../src/corpus/postgres-air.ts";
import * as V from "../src/corpus/verify-datasets.ts";
import { createPostgresAdmin, createPostgresDialect } from "../src/dialects/postgres/index.ts";
import { compareTables } from "../src/grader/compare.ts";
import { findCounterexample } from "../src/grader/counterexample.ts";
import * as T from "../src/types.ts";
import type { CounterexampleWitness } from "../src/types/grade.ts";

const CORPUS = path.resolve(import.meta.dir, "../../corpus");
const CONTAINER = `sqlbench-test-2b-${process.pid}`;
const INIT_SCRIPT = path.resolve(import.meta.dir, "../infra/postgres-init.sql");
const ADMIN_PASSWORD = "admin_test_password";
const RO_PASSWORD = "ro_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const SETUP_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 60_000;
const BASE_EVAL_TIMEOUT_MS = 10_000;
const DATASET_TEST = { timeout: 300_000 };
// The synthetic evaluator's pool holds four connections, so more workers would only queue.
const AUDIT_CONCURRENCY = 4;
const BUILD_CONCURRENCY = 2;
// Measured 220 of 357 judged pairs (61.6%); the run is deterministic, so the margin of about 13
// pairs leaves room for grader fixes that trade a few refutations.
const SQLEQ_RECALL_FLOOR = 0.58;
// Measured 78 of 115 judged pairs (67.8%) agreeing with the experts; the margin is about 5 pairs.
const FLEX_AGREEMENT_FLOOR = 0.63;
// Measured 13 of 55 judged broken rewrites (23.6%); the margin is 2 rewrites.
const PARSEVAL_DETECTION_FLOOR = 0.2;
const DOCKER_RUN = [
  ...`docker run -d --pull never --name ${CONTAINER} -p 127.0.0.1::5432 -e`.split(" "),
  "POSTGRES_INITDB_ARGS=--locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C.UTF-8",
  `--volume=${INIT_SCRIPT}:/docker-entrypoint-initdb.d/00-sqlbench-roles.sql:ro`,
  ...`-e POSTGRES_USER=bench_admin -e POSTGRES_PASSWORD=${ADMIN_PASSWORD}`.split(" "),
  ...`-e BENCH_PG_RO_PASSWORD=${RO_PASSWORD} postgres:17 -c shared_buffers=32MB`.split(" "),
  ..."-c max_connections=20 -c autovacuum=off -c track_activities=off".split(" "),
];
const PARSEVAL_SCHEMA_DIR = "sfu-db/ParSEval/example/postgres/schema";
const PARSEVAL_SCRIPTS: ReadonlyMap<string, readonly string[]> = new Map([
  ["tpch", ["dss.sql", "dss_ri.sql"]],
  ["tpcds", ["tpcds.sql", "tpcds_ri.sql"]],
  ["dsb", ["dsb.sql", "dsb_ri.sql"]],
  ["imdb_job", ["imdb_job.sql"]],
  ["so", ["so.sql"]],
]);
const BIRD_SCHEMA = "IBM/text2sql-eval-toolkit/data/benchmarks/bird_mini_dev_postgres-schema.json";
const SHAREABLE_STATEMENT = /^(?:create\s+(?:unique\s+)?index|create\s+table|alter\s+table)\b/i;
const QUALIFIED_NAME = /(?:"[^"]*"|\b[a-z_]\w*)\s*\.\s*(?:"|[a-z_])/i;
const SHARED_TAG_PREFIX = "$sqleq_";
const SETUP_TAG = `${SHARED_TAG_PREFIX}setup$`;
const STATEMENT_TAG = `${SHARED_TAG_PREFIX}statement$`;

type Catalog = T.Result<T.SchemaCatalog, string>;
type CatalogMap = ReadonlyMap<string, Catalog>;
type Work<I, O> = (item: I) => Promise<O>;
type Parsed = { readonly sql: string; readonly ast: T.SqlAstInfo };

// complete: the built database is the pair's whole database, so its empty tables are an instance
// the comparator judges. schema_only: the data lives upstream, so they only show both sides run.
interface AuditCase<L> {
  readonly name: string;
  readonly label: L;
  readonly data: "complete" | "schema_only";
  readonly catalog: Catalog;
  readonly gold: string;
  readonly candidate: string;
}

// unjudged means a side never ran on the setup's own empty tables, so no verdict applies.
type Verdict =
  | { readonly kind: "unjudged"; readonly detail: string }
  | { readonly kind: "comparator"; readonly detail: string }
  | { readonly kind: "refuted"; readonly floor: boolean; readonly witness: Witness }
  | { readonly kind: "accepted" };
type Witness = CounterexampleWitness;
type Judged<L> = { readonly audit: AuditCase<L>; readonly verdict: Verdict };

interface Lab {
  readonly config: T.DialectConnectionConfig;
  readonly adapter: T.DialectAdapter;
  readonly admin: T.DatabaseAdmin;
  readonly dir: string;
}

function sh(argv: readonly string[]): string {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...argv], { stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${exitCode}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

function dbId(raw: string): T.DbId {
  if (!T.isDbId(raw)) throw new Error(`invalid db id ${raw}`);
  return raw;
}

async function mapBounded<I, O>(items: readonly I[], limit: number, run: Work<I, O>): Promise<O[]> {
  const results: O[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      const item = items[index];
      if (item !== undefined) results[index] = await run(item);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

const rejects = (verdict: Verdict): boolean =>
  verdict.kind === "comparator" || verdict.kind === "refuted";
const tableName = (name: string): string => (name.split(".").at(-1) ?? name).toLowerCase();

function namedTables(catalog: T.SchemaCatalog, queries: readonly Parsed[]): T.TableSchema[] {
  const named = new Set(queries.flatMap((query) => query.ast.tables.map(tableName)));
  return catalog.tables.filter((table) => named.has(table.name.toLowerCase()));
}

// The floor fills only the gold query's tables and their foreign-key parents, and leaves a table
// that only the candidate reads empty, so an honest join to that table can lose every row there.
function hitsFloorRule(
  catalog: T.SchemaCatalog,
  [gold, candidate]: readonly [Parsed, Parsed],
  witness: Witness,
): boolean {
  const goldNames = new Set(gold.ast.tables.map(tableName));
  return namedTables(catalog, [candidate])
    .filter((table) => !goldNames.has(table.name.toLowerCase()))
    .some(
      (table) => !witness.instance.some((t) => t.table.name === table.name && t.rows.length > 0),
    );
}

async function parse(adapter: T.DialectAdapter, sql: string): Promise<T.Result<Parsed, string>> {
  const parsed = await adapter.parseAndValidateSelect(sql);
  return parsed.ok
    ? { ok: true, value: { sql, ast: parsed.value } }
    : { ok: false, error: `${parsed.error.reason}: ${parsed.error.message}` };
}

// The setups carry no rows, so running both queries on empty copies of their tables is the
// comparator step that a graded trial runs on the task database.
async function onEmptyTables(
  adapter: T.DialectAdapter,
  catalog: T.SchemaCatalog,
  queries: readonly [Parsed, Parsed],
): Promise<T.Result<readonly [T.CanonicalTable, T.CanonicalTable], string>> {
  const instance = namedTables(catalog, queries).map((table) => ({ table, rows: [] }));
  const sqls = queries.map((query) => query.sql);
  const run = await adapter.evalOnSyntheticInstance(
    catalog.dbId,
    instance,
    sqls,
    BASE_EVAL_TIMEOUT_MS,
  );
  if (!run.ok) return { ok: false, error: `tables did not load: ${run.error.message}` };
  const [gold, candidate] = run.value;
  if (gold?.ok !== true) return { ok: false, error: `gold: ${gold?.error.message}` };
  if (candidate?.ok !== true) return { ok: false, error: `candidate: ${candidate?.error.message}` };
  return { ok: true, value: [gold.value, candidate.value] };
}

async function judge<L>(adapter: T.DialectAdapter, audit: AuditCase<L>): Promise<Verdict> {
  const { catalog } = audit;
  if (!catalog.ok) return { kind: "unjudged", detail: `setup: ${catalog.error}` };
  const gold = await parse(adapter, audit.gold);
  const candidate = await parse(adapter, audit.candidate);
  if (!gold.ok) return { kind: "unjudged", detail: gold.error };
  if (!candidate.ok) return { kind: "unjudged", detail: candidate.error };
  const queries = [gold.value, candidate.value] as const;
  const base = await onEmptyTables(adapter, catalog.value, queries);
  if (!base.ok) return { kind: "unjudged", detail: base.error };
  const { orderByKeys } = gold.value.ast;
  const compared = compareTables(base.value[0], base.value[1], { orderByKeys });
  if (audit.data === "complete" && !compared.strictEx) {
    return { kind: "comparator", detail: compared.detail };
  }
  const request = { catalog: catalog.value, golds: [gold.value], candidate: candidate.value };
  const outcome = await findCounterexample(adapter, request);
  if (outcome.kind !== "refuted") return { kind: "accepted" };
  const floor = hitsFloorRule(catalog.value, queries, outcome.witness);
  return { kind: "refuted", floor, witness: outcome.witness };
}

async function judgeAll<L>(lab: Lab, audits: readonly AuditCase<L>[]): Promise<Judged<L>[]> {
  return mapBounded(audits, AUDIT_CONCURRENCY, async (audit) => ({
    audit,
    verdict: await judge(lab.adapter, audit),
  }));
}

const values = (rows: readonly T.CanonicalRow[]): unknown[] =>
  rows.map((row) => row.map((cell) => (cell.kind === "null" ? null : cell.value)));

const finding = ({ audit, verdict }: Judged<unknown>): object => {
  const { name: pair, gold, candidate } = audit;
  if (verdict.kind !== "refuted") return { pair, gold, candidate, verdict };
  const { instance, gold: expected, candidate: got } = verdict.witness;
  const tables = Object.fromEntries(instance.map(({ table, rows }) => [table.name, values(rows)]));
  const actual = got.ok ? values(got.value.rows) : got.error.message;
  return { pair, gold, candidate, tables, expected: values(expected.rows), actual };
};

// The share of judged pairs the grader tells apart; an unjudged pair never ran on PostgreSQL.
function detectionRate(judged: readonly Judged<unknown>[]): number {
  const ran = judged.filter(({ verdict }) => verdict.kind !== "unjudged");
  return ran.filter(({ verdict }) => rejects(verdict)).length / ran.length;
}

// Every script is gated as prepare gates corpus scripts, because psql runs it on this host.
async function buildCatalog(lab: Lab, name: string, sources: readonly string[]): Promise<Catalog> {
  const gated = sources.map((source, index) =>
    gateScript(source, path.join(lab.dir, `${name}_${index}.gated.sql`)),
  );
  const scripts = await Promise.all(gated).catch((error: unknown) => String(error));
  if (typeof scripts === "string") return { ok: false, error: `psql gate: ${scripts}` };
  const files = scripts.map((script) => script.file);
  const built = await lab.admin.buildDatabase(dbId(name), files, BUILD_TIMEOUT_MS);
  if (!built.ok) return { ok: false, error: `${built.error.kind}: ${built.error.message}` };
  // An adapter keeps one pool per database until it closes, and the server allows 20 connections.
  const introspector = await createPostgresDialect(lab.config);
  try {
    return { ok: true, value: await introspector.introspectSchema(dbId(name)) };
  } finally {
    await introspector.close();
  }
}

async function buildFromText(lab: Lab, name: string, text: string): Promise<Catalog> {
  const source = path.join(lab.dir, `${name}.sql`);
  await writeFile(source, text);
  return buildCatalog(lab, name, [source]);
}

const setupKey = (pair: V.SqleqPair): string => pair.setup.join(";\n");

// Plain DDL on unqualified names stays inside the schema the search_path names, so these setups
// share one database. The rest may create schemas or roll back, so each gets its own database.
function shareable(setup: readonly string[]): boolean {
  return setup.every((statement) => {
    const outsideStrings = statement.replaceAll(/'[^']*'/g, "''");
    return (
      SHAREABLE_STATEMENT.test(statement) &&
      !QUALIFIED_NAME.test(outsideStrings) &&
      !statement.includes(SHARED_TAG_PREFIX) &&
      V.scanSql(statement, V.CODE).hazards.length === 0
    );
  });
}

// A failing setup rolls back whole and leaves its schema empty, which the catalog split reports.
function sharedSetup(schema: string, setup: readonly string[]): string {
  const executes = setup.map((sql) => `EXECUTE ${STATEMENT_TAG}${sql}${STATEMENT_TAG};`);
  return [
    `CREATE SCHEMA ${schema};`,
    `DO ${SETUP_TAG} BEGIN PERFORM set_config('search_path', '${schema}', true);`,
    ...executes,
    `EXCEPTION WHEN OTHERS THEN NULL; END ${SETUP_TAG};`,
  ].join("\n");
}

function lookup<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`nothing was built for ${String(key)}`);
  return value;
}

function schemaCatalog(shared: T.SchemaCatalog, schema: string): Catalog {
  const tables = shared.tables.filter((table) => table.schema === schema);
  if (tables.length === 0) return { ok: false, error: "the setup did not load in its schema" };
  return { ok: true, value: { ...shared, ddl: "", tables } };
}

async function sqleqCatalogs(lab: Lab, pairs: readonly V.SqleqPair[]): Promise<CatalogMap> {
  const setups = [...new Map(pairs.map((pair) => [setupKey(pair), pair.setup])).entries()];
  const shared = setups.filter(([, setup]) => shareable(setup));
  const owned = setups.filter(([, setup]) => !shareable(setup));
  const script = shared.map(([, setup], index) => sharedSetup(`sqleq_${index}`, setup));
  const built = await buildFromText(lab, "sqleq_shared", script.join("\n"));
  if (!built.ok) throw new Error(`the shared sqleq database did not build: ${built.error}`);
  const { value } = built;
  const catalogs = shared.map(([key], i) => [key, schemaCatalog(value, `sqleq_${i}`)] as const);
  const own = await mapBounded([...owned.entries()], BUILD_CONCURRENCY, async ([i, [key, ddl]]) => {
    const text = ddl.map((statement) => `${statement}\n;`).join("\n");
    return [key, await buildFromText(lab, `sqleq_own_${i}`, text)] as const;
  });
  return new Map([...catalogs, ...own]);
}

async function parsevalCatalogs(lab: Lab): Promise<CatalogMap> {
  const built = await mapBounded([...PARSEVAL_SCRIPTS], BUILD_CONCURRENCY, async ([db, files]) => {
    const sources = files.map((file) => path.join(CORPUS, PARSEVAL_SCHEMA_DIR, file));
    return [db, await buildCatalog(lab, `parseval_${db}`, sources)] as const;
  });
  return new Map(built);
}

interface BirdColumn {
  readonly name: string;
  readonly type: string;
  readonly key: boolean;
  readonly references: readonly (readonly [table: string, column: string])[];
}

function list(raw: unknown, where: string): readonly unknown[] {
  if (!Array.isArray(raw)) throw new Error(`${where}: expected a list`);
  return raw;
}

function birdColumn(raw: unknown, where: string): BirdColumn {
  const [name, type] = [jsonString(raw, "name", where), jsonString(raw, "type", where)];
  if (!/^[A-Z ]+$/.test(type)) throw new Error(`${where}: unexpected column type ${type}`);
  const references = list(jsonField(raw, "foreign_keys", where), where).map(
    (ref) =>
      [jsonString(ref, "target_table", where), jsonString(ref, "target_column", where)] as const,
  );
  return { name, type, key: jsonField(raw, "primary_key", where) === true, references };
}

// PostgreSQL needs a unique target, so a reference is declared only to a whole one-column key.
function birdDdl(schema: unknown, database: string): string {
  const where = `${BIRD_SCHEMA} ${database}`;
  const specs = jsonField(jsonField(schema, database, where), "tables", where);
  if (typeof specs !== "object" || specs === null) throw new Error(`${where}: no table map`);
  const tables = Object.entries(specs).map(([name, spec]: [string, unknown]) => {
    const columns = list(jsonField(spec, "columns", where), where);
    return { name, columns: columns.map((raw) => birdColumn(raw, where)) };
  });
  const keys = new Map(
    tables.map((t) => [t.name, t.columns.filter((c) => c.key).map((c) => c.name)]),
  );
  const creates = tables.map(({ name, columns }) => {
    const key = (keys.get(name) ?? []).map(quoteIdent);
    const parts = columns.map((c) => `${quoteIdent(c.name)} ${c.type}`);
    if (key.length > 0) parts.push(`PRIMARY KEY (${key.join(", ")})`);
    return `CREATE TABLE ${quoteIdent(name)} (${parts.join(", ")});`;
  });
  const references = tables.flatMap(({ name, columns }) =>
    columns.flatMap((column) =>
      column.references
        .filter(([target, targetColumn]) => keys.get(target)?.join() === targetColumn)
        .map(([target, targetColumn]) => {
          const [from, to] = [quoteIdent(column.name), quoteIdent(targetColumn)];
          return `ALTER TABLE ${quoteIdent(name)} ADD FOREIGN KEY (${from}) REFERENCES ${quoteIdent(target)} (${to});`;
        }),
    ),
  );
  return [...creates, ...references].join("\n");
}

async function flexCatalogs(lab: Lab, databases: readonly string[]): Promise<CatalogMap> {
  const schema: unknown = await Bun.file(path.join(CORPUS, BIRD_SCHEMA)).json();
  const build = async (db: string) =>
    [db, await buildFromText(lab, `flex_${db}`, birdDdl(schema, db))] as const;
  return new Map(await mapBounded(databases, BUILD_CONCURRENCY, build));
}

// SQLite quotes names with backticks where PostgreSQL uses double quotes.
const postgresQuoting = (sql: string): string =>
  sql.replaceAll(/`([^`]*)`/g, (_, name: string) => quoteIdent(name));

// Split consensus and unjudged pairs carry no verdict to agree with.
function expertAgreement(judged: readonly Judged<V.FlexPair["verdict"]>[]): number {
  const ruled = judged.filter((j) => j.audit.label !== "split" && j.verdict.kind !== "unjudged");
  const agreeing = ruled.filter((j) => rejects(j.verdict) === (j.audit.label === "incorrect"));
  return agreeing.length / ruled.length;
}

describe.skipIf(!existsSync(CORPUS))("the scorer against the upstream corpus", () => {
  let lab: Lab | null = null;
  let dir = "";
  const live = (): Lab => {
    if (lab === null) throw new Error("integration setup did not finish");
    return lab;
  };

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
    dir = await mkdtemp(path.join(tmpdir(), "sqlbench-2b-"));
    const config = { adminUrl, readOnlyUrl };
    const admin = createPostgresAdmin(config);
    lab = { config, adapter: await createPostgresDialect(config), admin, dir };
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await lab?.adapter.close();
    await lab?.admin.close();
    sh(["docker", "rm", "-f", "-v", CONTAINER]);
    if (dir !== "") await rm(dir, { recursive: true, force: true });
  });

  test("sqleq: equivalent pairs survive and different ones are caught", DATASET_TEST, async () => {
    const pairs = await V.readSqleqPairs(CORPUS);
    const catalogs = await sqleqCatalogs(live(), pairs);
    const audits = pairs.map((pair) => ({
      name: pair.file,
      label: pair.truth,
      data: "complete" as const,
      catalog: lookup(catalogs, setupKey(pair)),
      gold: pair.q1,
      candidate: pair.q2,
    }));
    const judged = await judgeAll(live(), audits);
    const equivalent = judged.filter(({ audit }) => audit.label === "equivalent");
    const floored = equivalent.filter(({ verdict: v }) => v.kind === "refuted" && v.floor);
    const unsound = equivalent.filter((item) => rejects(item.verdict) && !floored.includes(item));
    expect(unsound.map(finding)).toEqual([]);
    expect(floored.map(finding)).toEqual([]);
    const different = judged.filter(({ audit }) => audit.label === "not-equivalent");
    expect(detectionRate(different)).toBeGreaterThanOrEqual(SQLEQ_RECALL_FLOOR);
  });

  test("FLEX: grader verdicts agree with the three-expert consensus", DATASET_TEST, async () => {
    const pairs = await V.readFlexPairs(CORPUS);
    const catalogs = await flexCatalogs(live(), [...new Set(pairs.map((pair) => pair.birdDb))]);
    const audits = pairs.map((pair, index) => ({
      name: `flex[${index}] bird:${pair.birdQuestionId}`,
      label: pair.verdict,
      data: "schema_only" as const,
      catalog: lookup(catalogs, pair.birdDb),
      gold: postgresQuoting(pair.goldSql),
      candidate: postgresQuoting(pair.predictedSql),
    }));
    const judged = await judgeAll(live(), audits);
    expect(expertAgreement(judged)).toBeGreaterThanOrEqual(FLEX_AGREEMENT_FLOOR);
  });

  test("ParSEval: every schema loads and broken rewrites are detected", DATASET_TEST, async () => {
    const catalogs = await parsevalCatalogs(live());
    const failed = [...catalogs].flatMap(([db, catalog]) => (catalog.ok ? [] : [db]));
    expect(failed).toEqual([]);
    const pairs = await V.readParsevalPairs(CORPUS);
    const audits = pairs.map((pair) => ({
      name: `${pair.database}:${pair.valId}`,
      label: pair.equivalent,
      data: "schema_only" as const,
      catalog: lookup(catalogs, pair.database),
      gold: pair.originalSql,
      candidate: pair.rewrittenSql,
    }));
    const broken = (await judgeAll(live(), audits)).filter(({ audit }) => !audit.label);
    expect(detectionRate(broken)).toBeGreaterThanOrEqual(PARSEVAL_DETECTION_FLOOR);
  });
});
