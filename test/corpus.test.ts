import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as B from "../src/corpus/bird.ts";
import { expandDefogGold, ingestDefog } from "../src/corpus/defog.ts";
import * as M from "../src/corpus/manifest.ts";
import { ingestPostgresAir, postgresAirComments, splitPgDump } from "../src/corpus/postgres-air.ts";
import * as P from "../src/corpus/prepare.ts";
import { ingestTrack4, renderDbolympics } from "../src/corpus/track4.ts";
import * as V from "../src/corpus/verify-datasets.ts";
import type * as T from "../src/types.ts";
import { decodeTaskManifest } from "../src/types/artifacts/tasks.ts";

const CORPUS = path.resolve(import.meta.dir, "../../corpus");
const scratch: string[] = [];
const ok = <V>(value: V): T.Result<V, never> => ({ ok: true, value });
const refuse = (): Promise<never> => Promise.reject(new Error("unexpected external call"));
const ids = (items: readonly { readonly id: string }[]): string[] => items.map((i) => i.id);
const failure = (work: Promise<unknown>): Promise<string> => work.then(String, String);
const fakeDownload = (_: string, dest: string) => Bun.write(dest, "fake").then(() => undefined);

function spec(id: string, extra: Partial<T.TaskSpec> = {}): T.TaskSpec {
  return {
    id: M.brandTaskId(id),
    track: "functional",
    dbId: M.brandDbId("defog_academic"),
    dialect: "postgres",
    question: "How many authors?",
    evidence: null,
    goldSql: ["SELECT COUNT(*) FROM author", "SELECT COUNT(aid) FROM author"],
    baselineSql: null,
    difficulty: "simple",
    featureTags: ["window"],
    efficiencyEligible: false,
    profiles: ["core", "full"],
    source: { repo: "defog-ai/sql-eval", path: "data/x.csv", id: "3" },
    ...extra,
  };
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sqlbench-corpus-"));
  scratch.push(dir);
  return dir;
}

const restricted = async (file: string): Promise<string[]> =>
  /^\\restrict ([0-9a-f]{32})\n([\s\S]*)\\unrestrict \1\n$/.exec(await Bun.file(file).text()) ?? [];

function context(cacheDir: string, ports: Partial<M.IngestContext> = {}): M.IngestContext {
  return { corpusDir: CORPUS, cacheDir, download: refuse, run: refuse, ...ports };
}

afterAll(async () => {
  await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("Defog templates expand to every column subset and repeat it in GROUP BY {}", () => {
  expect(expandDefogGold("SELECT {a, b}, COUNT(*) FROM t GROUP BY {}; SELECT 1").join(" | ")).toBe(
    "SELECT a, COUNT(*) FROM t GROUP BY a | SELECT b, COUNT(*) FROM t GROUP BY b | SELECT a, b, COUNT(*) FROM t GROUP BY a, b | SELECT 1",
  );
});

test("pg_dump splitting routes statements per database and passes COPY data through", async () => {
  const dir = await tempDir();
  const set = "SET statement_timeout = 0;\n";
  const orderTable = 'CREATE TABLE public."order" (\n    order_id bigint NOT NULL\n);\n';
  const orderRows =
    'COPY public."order" (order_id) FROM stdin;\n7\tsemi; colon\n-- not a comment inside COPY\n\\.\n';
  const cardsObjects =
    "CREATE SEQUENCE public.cards_id_seq\n    START WITH 1;\nCREATE TABLE public.cards (id integer, note text DEFAULT 'a;b');\n";
  const dump = `--
-- PostgreSQL database dump
\\restrict k3y
${set}${orderTable}ALTER TABLE public."order" OWNER TO someone;
${cardsObjects}${orderRows}GRANT ALL ON SCHEMA public TO PUBLIC;
\\unrestrict k3y
`;
  await Bun.write(path.join(dir, "dump.sql"), dump);
  const out = (db: string): string => path.join(dir, `${db}.sql`);
  await Bun.write(out("financial"), "\\! touch /tmp/pwned\n".repeat(99));
  const outputs = new Map(["financial", "card_games"].map((db) => [db, out(db)] as const));
  const owners = new Map(Object.entries({ order: "financial", cards: "card_games" }));
  await splitPgDump(path.join(dir, "dump.sql"), outputs, B.birdDumpRoute(owners));
  const [, key, financial] = await restricted(out("financial"));
  const [, cardsKey, cards] = await restricted(out("card_games"));
  expect(key).not.toBe(cardsKey);
  expect([financial, cards]).toEqual([set + orderTable + orderRows, set + cardsObjects]);
});

const CORPUS_SQL = [
  ["dbolympics/dbolympics/schema/ddl/postgres.sql", ingestTrack4],
  ["sfu-db/ParSEval/example/postgres/schema/dss.sql", ingestTrack4],
  ["sfu-db/ParSEval/example/postgres/schema/dss_ri.sql", ingestTrack4],
  ["defog-ai/defog-data/defog_data/x/x.sql", ingestDefog],
] as const;
// Readers take only the columns they name, so one CSV feeds Defog questions and ParSEval pairs.
const CSV = ["questions_gen", "instruct_basic", "instruct_advanced"]
  .map((stem) => `defog-ai/sql-eval/data/${stem}_postgres.csv`)
  .concat("sfu-db/ParSEval/example/postgres/GPT-5.4 (1).csv");

test.each([
  ["SET a = 1;\n\\! touch /tmp/pwned\n", 2],
  ["CREATE TABLE t (\n\\! touch /tmp/pwned\n);\n", 2],
  ["SELECT 1 \\! touch /tmp/pwned\n;\n", 1],
  ["CREATE TABLE t ( -- note\r\\! touch /tmp/pwned\n);\n", 1],
  ["SELECT 'a\0'\n' \\! touch /tmp/pwned';\n", 1],
  ["SET standard_conforming_strings = off;\nSELECT 'a\\'' \\! touch /tmp/pwned #'\n;\n", 2],
  ["SELECT é$t$ \\! touch /tmp/pwned $t$;\n", 1],
  ["SELECT 1$t$ ' $t$;\n\\! touch /tmp/pwned\n';\n", 1],
  ["SELECT 1; COPY t FROM stdin;\nx'\n\\.\n\\! touch /tmp/pwned\n';\n", 1],
  ["COPY/**/t FROM stdin;\n\\! touch /tmp/pwned\n\\.\n", 1],
  ["COPY t (a) FROM stdin;\n\\.\r\n\\! touch /tmp/pwned\n\\.\n", 2],
  ["\\restrict a1\nSELECT 1;\n\\unrestrict b2\n", 3],
  ["\\restrict a1\nSELECT 1;\n", 2],
])("the dump gate and every corpus ingester reject psql meta-commands: %j", async (dump, line) => {
  const [corpusDir, cacheDir] = [await tempDir(), await tempDir()];
  const header = "db_name,question,query,db_id,val_id,original_sql,equiv,rewritten_sql,speedup";
  for (const file of CSV)
    await Bun.write(path.join(corpusDir, file), `${header}\nx,q,1,tpch,1,1,True,1,2`);
  for (const [source, ingest] of CORPUS_SQL) {
    for (const [other] of CORPUS_SQL)
      await Bun.write(path.join(corpusDir, other), other === source ? dump : "SELECT 1;\n");
    const file = path.join(corpusDir, source);
    const split = await failure(splitPgDump(file, new Map([["db", `${file}.out`]]), () => "db"));
    expect(split).toStartWith(`Error: ${file}:${line}: `);
    expect(await failure(ingest(context(cacheDir, { corpusDir })))).toBe(split);
  }
  expect((await restricted(path.join(cacheDir, "dbolympics/postgres.sql")))[2]).toBe("SELECT 1;\n");
  expect<string extends M.DatabasePlan["scripts"][number] ? 1 : 0>(0).toBe(0);
});

test.each([
  ["/c/nation\n\\! touch pwned.csv", null, "name"],
  ["/c/nation.csv", ["n_name\n\\! touch /tmp/pwned"], "name"],
  ["c/nation.csv", null, "path"],
  ["/c/it's/nation.csv", null, "path"],
] as const)("\\copy lines refuse names and paths psql could misparse: %j", (csv, columns, bad) => {
  expect(() => M.copyCommand(csv, columns)).toThrow(`unsafe \\copy ${bad}`);
});

test("dbolympics rendering expands all 18 points innermost first, skipping strings", () => {
  const sql = `SELECT {{date_diff_days(o.a, o.b)}}, {{year_month(o.c)}}, {{date_trunc('month', o.c)}},
{{bool_or(o.f)}}, {{percentile_cont(0.5, coalesce(o.x, 0))}},
{{percentile_cont_filter(0.9, o.x, o.y > 1)}}, {{string_agg_sorted(o.s, ', ')}},
{{string_agg_distinct_sorted(o.s, '{{x}}')}}, {{count_distinct_pair(o.a, o.b)}},
{{equals_any('x', o.tags)}}, {{add_minutes(o.t, 5)}}, {{whole_days_between(o.a, o.b)}},
{{timestamp_midpoint(o.a, o.b)}}, {{divide_int(o.n, 2)}},
{{divide_decimal({{seconds_between(o.a, o.b)}}, 60)}},
{{count_distinct_over(o.k, (PARTITION BY o.g))}} FROM o {{fetch_first(10)}}`;
  expect(renderDbolympics(sql))
    .toBe(`SELECT (CAST(o.b AS DATE) - CAST(o.a AS DATE)), to_char(o.c, 'YYYY-MM'), date_trunc('month', o.c),
BOOL_OR(o.f), PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY coalesce(o.x, 0)),
PERCENTILE_CONT(0.9) WITHIN GROUP (ORDER BY o.x) FILTER (WHERE o.y > 1), STRING_AGG(o.s, ', ' ORDER BY o.s),
STRING_AGG(DISTINCT o.s, '{{x}}' ORDER BY o.s), COUNT(DISTINCT (o.a, o.b)),
'x' IN (SELECT dbo_unnest.dbo_element FROM UNNEST(o.tags) AS dbo_unnest(dbo_element)), o.t + 5 * INTERVAL '1 minute', EXTRACT(DAY FROM o.b - o.a),
o.a + (o.b - o.a) * 0.5, o.n / 2,
CAST(EXTRACT(EPOCH FROM (o.b - o.a)) AS NUMERIC(18,6)) / 60,
(DENSE_RANK() OVER (PARTITION BY o.g ORDER BY o.k ASC NULLS FIRST) + DENSE_RANK() OVER (PARTITION BY o.g ORDER BY o.k DESC NULLS LAST) - 1 - MAX(CASE WHEN o.k IS NULL THEN 1 ELSE 0 END) OVER (PARTITION BY o.g)) FROM o FETCH FIRST 10 ROWS ONLY`);
  expect(() => renderDbolympics("SELECT {{year_month(a, b)}}")).toThrow("unknown placeholder");
});

test("reference results compare the way dbolympics' own checker does", () => {
  const micros = String(Date.UTC(2023, 0, 3, 9) * 1000 + 411_140);
  const row: T.CanonicalRow = [
    { kind: "int", value: "9007199254740993" },
    { kind: "decimal", value: "9.4334698808703912819" },
    { kind: "float", value: 0.1 },
    { kind: "timestamp_utc", value: micros },
    { kind: "bool", value: true },
    { kind: "null" },
    { kind: "json", value: '{"b":1,"a":[1,2]}' },
  ];
  const table: T.CanonicalTable = { columns: [], rows: [row] };
  const reference = '9.43347|0.1000|2023-01-03 09:00:00.41114|t||{"a": [1, 2], "b": 1}'.split("|");
  const mismatch = (...rows: string[][]) => P.referenceMismatch(table, rows);
  expect(mismatch(["9007199254740993", ...reference])).toBeNull();
  expect(mismatch(["9007199254740992", ...reference])).toStartWith("row 1: ");
  expect(mismatch(["9007199254740993", "9.4346", ...reference.slice(1)])).not.toBeNull();
  expect(mismatch()).toBe("1 rows, reference has 0");
});

test("tasks.jsonl round-trips sorted tasks and rejects a malformed field by name and line", async () => {
  const file = path.join(await tempDir(), "tasks.jsonl");
  const tasks = [spec("d:b", { difficulty: "hard" }), spec("d:a")];
  const written = await M.writeTaskManifest(file, tasks);
  expect(ids(written.tasks)).toEqual(["d:a", "d:b"]);
  const read = async () => decodeTaskManifest(await Bun.file(file).text(), file);
  expect(await read()).toEqual(ok(written));
  const bad = (at: string): T.Result<never, string> => ({ ok: false, error: `${file}:${at}` });
  const good = JSON.stringify(spec("d:a"));
  await Bun.write(file, `${good}\n${good.replace('"simple"', '"extreme"')}\n`);
  expect(await read()).toEqual(bad("2.difficulty: expected one of simple|moderate|hard"));
  await Bun.write(file, `${good.replace(/"goldSql":\[[^\]]*\]/, '"goldSql":[]')}\n`);
  expect(await read()).toEqual(bad("1.goldSql: expected at least one SQL"));
  await Bun.write(file, `${good}\n${good}\n`);
  expect(await read()).toEqual(bad("2.id: duplicate task d:a"));
});

test("profile selection fills quotas by difficulty, keeps smoke in core, ignores input order", () => {
  const tracks: readonly T.TrackId[] = ["functional", "dirty_schema", "warehouse", "optimize"];
  const tags: readonly T.SqlFeatureTag[][] = [[], ["window"], ["joins>=3", "cte"], ["subquery"]];
  const levels: readonly T.Difficulty[] = ["simple", "moderate", "hard"];
  const candidates = tracks.flatMap((track) =>
    Array.from({ length: 120 }, (_, n): P.Candidate => {
      const shape = { track, difficulty: levels[n % 3] ?? "hard", featureTags: tags[n % 4] ?? [] };
      return { core: n % 7 !== 0, spec: spec(`${track}:${n}`, shape) };
    }),
  );
  const chosen = (list: readonly P.Candidate[], profile: T.ExecutionProfile) =>
    ids(P.assignProfiles(list).tasks.filter((t) => t.profiles.includes(profile))).sort();
  const shuffled = [...candidates.slice(200), ...candidates.slice(0, 200)].reverse();
  for (const profile of ["smoke", "core"] as const) {
    expect(chosen(candidates, profile)).toEqual(chosen(candidates, profile));
    expect(chosen(shuffled, profile)).toEqual(chosen(candidates, profile));
  }
  const { tasks, shortfalls } = P.assignProfiles(candidates);
  const count = (list: readonly T.TaskSpec[], key: (t: T.TaskSpec) => string) =>
    Object.fromEntries([...Map.groupBy(list, key)].map(([k, v]) => [k, v.length]));
  const core = tasks.filter((t) => t.profiles.includes("core"));
  expect(Object.values(count(core, (t) => t.track))).toEqual([30, 70, 50, 30]);
  const functional = core.filter((t) => t.track === "functional");
  expect(count(functional, (t) => t.difficulty)).toEqual({ simple: 5, moderate: 12, hard: 13 });
  expect(Object.keys(count(functional, (t) => t.featureTags.join("+"))).length).toBe(4);
  const smoke = tasks.filter((t) => t.profiles.includes("smoke"));
  expect(Object.values(count(smoke, (t) => t.track))).toEqual([5, 5, 5, 5]);
  expect(smoke.every((t) => t.profiles.includes("core"))).toBe(true);
  expect(core.some((t) => candidates.some((c) => c.spec.id === t.id && !c.core))).toBe(false);
  expect(shortfalls).toEqual([]);
});

describe.if(existsSync(path.join(CORPUS, "defog-ai")))("against the upstream corpus", () => {
  test("Defog ingests expanded gold and a comment for every described column", async () => {
    const cacheDir = await tempDir();
    const defog = await ingestDefog(context(cacheDir));
    expect([defog.tasks.length, defog.databases.length]).toEqual([314, 11]);
    const merchant = defog.tasks.find((t) => t.id === "defog:instruct_advanced:53");
    expect(merchant?.goldSql.map((sql) => /GROUP BY ([^)]*)\)/.exec(sql)?.[1]).join(" | ")).toBe(
      "m.mid, m.category | m.name, m.category | m.mid, m.name, m.category",
    );
    const [, , comments] = await restricted(path.join(cacheDir, "defog/academic.comments.sql"));
    expect(comments?.match(/^COMMENT ON COLUMN /gm)?.length).toBe(42);
  });

  test("BIRD overlays the noise-study fixes and quarantines wrong gold", async () => {
    const { tasks, quarantined } = await B.birdTasks(CORPUS);
    const byId = (id: string) => tasks.find((t) => t.id === id);
    expect(["bird:186", "bird:192"].map((id) => byId(id)?.goldSql.join(" | "))).toEqual([
      "SELECT CAST(SUM(CASE WHEN a.frequency = 'POPLATEK TYDNE' THEN 1 ELSE 0 END) AS REAL) * 100 / COUNT(DISTINCT c.client_id) AS percentage FROM account a JOIN disp d ON a.account_id = d.account_id JOIN client c ON d.client_id = c.client_id WHERE c.gender = 'M'",
      "SELECT AVG(T2.amount) FROM account AS T1 INNER JOIN loan AS T2 ON T1.account_id = T2.account_id WHERE T2.status IN ('C', 'D') AND T1.frequency = 'POPLATEK PO OBRATU'",
    ]);
    expect(byId("bird:129")?.question).toContain("by district ids");
    const flex = "flex:gold_disagrees_with_expert_approved_answer";
    expect(quarantined.map((q) => `${q.id} ${q.reason}`).sort()).toEqual([
      ...["1166", "1185", "234", "25"].map((id) => `bird:${id} noise_study:category_3`),
      ...["31", "32", "37"].map((id) => `bird:${id} ${flex}`),
      "bird:46 noise_study:category_3",
      `bird:77 ${flex}`,
      "bird:95 noise_study:category_6",
    ]);
  });

  test("BIRD descriptions yield a COMMENT ON COLUMN for every column, not just the last", async () => {
    const dir = "niklaswretblad/the-effects-of-noise-in-text-to-SQL/datasets/database_description";
    const text = await Bun.file(path.join(CORPUS, dir, "loan.csv")).text();
    const columns = ["loan_id", "account_id", "date", "amount", "duration", "payments", "status"];
    const { statements, unmatched } = B.birdColumnComments(text, "loan", columns);
    expect(unmatched).toEqual([]);
    expect(statements.map((s) => /"loan"\."([^"]+)"/.exec(s)?.[1])).toEqual(columns);
    expect(statements[3]).toBe(
      `COMMENT ON COLUMN public."loan"."amount" IS 'approved amount. unit：US dollar';`,
    );
  });

  test("every dbolympics query renders to PostgreSQL with no placeholder left", async () => {
    const dir = path.join(CORPUS, "dbolympics/dbolympics/workload/queries");
    const files = await Array.fromAsync(new Bun.Glob("q[0-9][0-9][0-9].sql").scan({ cwd: dir }));
    const texts = await Promise.all(files.map((file) => Bun.file(path.join(dir, file)).text()));
    const names = [...texts.join("\n").matchAll(/\{\{\s*([a-z_]+)\s*\(/g)].map((m) => m[1]);
    expect([files.length, new Set(names).size]).toEqual([409, 18]);
    expect(texts.filter((sql) => renderDbolympics(sql).includes("{{"))).toEqual([]);
  });

  test("sqleq, FLEX and ParSEval readers return typed, labelled pairs", async () => {
    const pairs = await V.readSqleqPairs(CORPUS);
    const equivalent = pairs.filter((p) => p.truth === "equivalent");
    expect([pairs.length, equivalent.length]).toEqual([747, 240]);
    expect(pairs.find((p) => p.file === "lexing/escape_string_quote.sql")).toEqual({
      file: "lexing/escape_string_quote.sql",
      truth: "equivalent",
      binding: "index",
      setup: ['create table "t" ("id" INTEGER PRIMARY KEY, "s" TEXT)'],
      q1: `SELECT "id" FROM "t" WHERE "s" <> E'a\\';b'`,
      q2: `SELECT "id" FROM "t" WHERE E'a\\';b' <> "s"`,
    });
    const text =
      "-- truth: not-equivalent\n-- binding: gather\nSELECT 1 /* a; /* b; */ c; */;\nSELECT $$;$$;";
    const nested = V.parseSqleqPair(text, "x.sql");
    expect([nested.truth, nested.binding, nested.q1, nested.q2].join(" | ")).toBe(
      "not-equivalent | gather | SELECT 1 /* a; /* b; */ c; */ | SELECT $$;$$",
    );
    const flex = await V.readFlexPairs(CORPUS);
    const negatives = flex.filter((p) => !p.executionMatch && p.verdict === "correct");
    const matched = flex.filter((p) => p.executionMatch).length;
    expect([flex.length, matched, negatives.length]).toEqual([200, 100, 17]);
    const parseval = await V.readParsevalPairs(CORPUS);
    expect([parseval.length, parseval.filter((p) => p.equivalent).length]).toEqual([280, 224]);
  });

  test("postgres_air comments every catalog table and column; a dead mirror names the fix", async () => {
    const catalog = "timescale/text-to-sql-eval/datasets/postgres_air/catalogs/default";
    const yaml = await Bun.file(path.join(CORPUS, catalog, "postgres_air.yaml")).text();
    const statements = postgresAirComments(yaml);
    expect(statements.filter((s) => s.startsWith("COMMENT ON TABLE")).length).toBe(10);
    expect(statements).toContain(
      `COMMENT ON TABLE "postgres_air"."booking_leg" IS 'Each row in booking_leg represents an individual flight segment tied to a booking and flight.';`,
    );
    const failing = context(await tempDir(), { download: () => Promise.reject(new Error("403")) });
    expect(await failure(ingestPostgresAir(failing))).toContain("&confirm=t failed");
  });

  test("downloads must match their pinned SHA-256; an unpinned one prints its digest", async () => {
    const dir = await tempDir();
    const fake = context(dir, { download: fakeDownload });
    const actual = M.sha256Hex("fake");
    expect(await M.fetchPinned(fake, { url: "u", sha256: actual }, `${dir}/u`)).toBe(`${dir}/u`);
    const unpinned = M.fetchPinned(fake, { url: "v", sha256: null }, `${dir}/v`);
    expect(await failure(unpinned)).toContain(`set sha256: "${actual}"`);
    await Bun.write(path.join(dir, "bird/minidev.zip"), "fake");
    for (const [ingest, digest] of [
      [B.ingestBird, "cc48ba16838204e4e214512030cb572eeb5f7bcdd999bae4b9b6ff12ec13b92f"],
      [ingestTrack4, "25f9d893c54f903366e0c263f88db0d429dbc2b159d4987ebc1e203242a7e988"],
      [ingestPostgresAir, "f132969856e8b0599c43db21d0c5da1a5335b6af400ab8918fc38c6b8437cce5"],
    ] as const)
      expect(await failure(ingest(fake))).toContain(`expected ${digest}, actual ${actual}`);
  });

  test("Track 4 runs each external step once and reuses the cache after", async () => {
    const cacheDir = await tempDir();
    const calls: string[] = [];
    const fakes: Readonly<Record<string, (args: readonly string[]) => Promise<unknown>>> = {
      duckdb: async ([, script = ""]) => {
        for (const m of script.matchAll(/EXPORT DATABASE '([^']+)'/g))
          await Bun.write(path.join(m[1] ?? "", "nation.csv"), "n_nationkey,n_name\n0,ALGERIA\n");
        for (const m of script.matchAll(/ TO '([^']+)'/g)) await Bun.write(m[1] ?? "", "code\nx\n");
      },
      cargo: (args) => Bun.write(path.join(args.at(-1) ?? "", "release/dbolympics"), String(args)),
      generate: (args) => mkdir(path.join(args[4] ?? "", "user_statuses"), { recursive: true }),
      pgarrays: (args) => mkdir(args[3] ?? "", { recursive: true }),
    };
    const run: M.ProcessRunner = async ({ argv }) => {
      const [tool = "", ...args] = argv;
      const name = path.basename(tool) === "dbolympics" ? (args[0] ?? "") : tool;
      calls.push(name);
      await fakes[name]?.(args);
      return ok(undefined);
    };
    await Bun.write(path.join(cacheDir, "parseval/imdb/csv/aka_name.csv"), '1,2,"S, J",,a,b\n');
    const first = await ingestTrack4(context(cacheDir, { run }));
    expect(await ingestTrack4(context(cacheDir, { run }))).toEqual(first);
    expect(calls.join(" ")).toBe("duckdb duckdb cargo generate pgarrays duckdb");
    const bin = `${cacheDir}/dbolympics/target/release/dbolympics`;
    expect(await Bun.file(bin).text()).toContain(`${cacheDir}/dbolympics/crate/Cargo.toml`);
    expect(first.databases.map((d) => String(d.dbId)).join(" ")).toBe(
      "parseval_imdb_job parseval_tpcds parseval_tpch dbolympics_sf1",
    );
    const tpch = first.databases.find((d) => d.dbId === "parseval_tpch")?.scripts ?? [];
    expect(tpch.map((s) => path.basename(s.file)).join()).toBe("dss.sql,tpch.copy.sql,dss_ri.sql");
    const copies = [tpch[1]?.file ?? "", path.join(cacheDir, "parseval/imdb_job.copy.sql")];
    expect(await Promise.all(copies.map((file) => Bun.file(file).text()))).toEqual([
      `\\copy "nation" ("n_nationkey", "n_name") FROM '${cacheDir}/parseval/tpch/csv/nation.csv' WITH (FORMAT csv, HEADER true)\n`,
      `\\copy "aka_name" FROM '${cacheDir}/parseval/imdb/csv/aka_name.csv' WITH (FORMAT csv, ESCAPE '\\')\n`,
    ]);
    expect(first.tasks.length).toBe(180 + 409);
    expect(new Set(first.quarantined.map((q) => q.reason))).toEqual(
      new Set(["parseval: no data generator for dsb", "parseval: no data generator for so"]),
    );
    const task = (id: string) => first.tasks.find((t) => t.id === id);
    expect(task("parseval:tpch:53")?.goldSql[1]).toBe(task("parseval:tpch:53")?.baselineSql ?? "");
    expect(task("parseval:tpch:54")?.goldSql[0]).toBe(task("parseval:tpch:54")?.baselineSql ?? "");
  });

  test("prepare gates Defog gold through fake database ports and writes tasks.jsonl", async () => {
    const cacheDir = await tempDir();
    const builds: string[] = [];
    const admin: T.DatabaseAdmin = {
      buildDatabase: async (dbId, scripts) => {
        builds.push(dbId, ...scripts.filter((f) => !existsSync(f) || !f.startsWith(cacheDir)));
        return ok(undefined);
      },
      close: async () => {},
    };
    const rows = (dbId: string): T.CanonicalRow[] =>
      dbId === "defog_broker" ? [] : [[{ kind: "int", value: "1" }]];
    const none = { tables: [], orderByKeys: [], literals: [], features: [], environmentReads: [] };
    const adapter: T.DialectAdapter = {
      dialect: "postgres",
      parseAndValidateSelect: async () => ok({ ...none, hasLimit: false }),
      executeReadOnly: async (dbId, sql) =>
        sql.includes("consumer_div")
          ? { ok: false, error: { kind: "runtime", message: "boom" } }
          : ok({ table: { columns: [], rows: rows(dbId) }, truncated: false, execMs: 1 }),
      introspectSchema: refuse,
      explainOnly: refuse,
      profileEfficiency: refuse,
      evalOnSyntheticInstance: refuse,
      close: async () => {},
    };
    const tasksFile = path.join(cacheDir, "tasks.jsonl");
    const options = { corpusDir: CORPUS, cacheDir, tasksFile, tracks: ["functional" as const] };
    const deps = { adapter, admin, download: refuse, run: refuse };
    const report = await P.prepareCorpus(options, deps);
    expect([...new Set(report.quarantined.map((q) => q.reason))]).toEqual(["gold 1 failed: boom"]);
    const tasks = decodeTaskManifest(await Bun.file(tasksFile).text(), tasksFile);
    expect(tasks).toEqual(ok(report.manifest));
    const core = report.manifest.tasks.filter((t) => t.profiles.includes("core"));
    expect([builds.length, core.length]).toEqual([11, 30]);
    expect(core.some((t) => t.dbId === "defog_broker")).toBe(false);
    expect(report.manifest.tasks.some((t) => t.dbId === "defog_broker")).toBe(true);
    expect(report.manifest.tasks.some((t) => t.efficiencyEligible)).toBe(false);
  });
});
