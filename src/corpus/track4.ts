import { cp, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import type { DbId } from "../types/ids.ts";
import {
  brandDbId,
  brandTaskId,
  cached,
  copyScript,
  type CsvLayout,
  type DatabasePlan,
  fetchPinned,
  globFiles,
  type IngestContext,
  jsonField,
  jsonString,
  parseCsv,
  type PinnedUrl,
  type Quarantine,
  quoteLiteral,
  runChecked,
  type TaskDraft,
  type TrackIngest,
} from "./manifest.ts";
import { gateScript } from "./postgres-air.ts";
import { readParsevalPairs } from "./verify-datasets.ts";

const DUCKDB_TIMEOUT_MS = 30 * 60_000;
const CARGO_BUILD_TIMEOUT_MS = 45 * 60_000;
const GENERATE_TIMEOUT_MS = 60 * 60_000;
const UNTAR_TIMEOUT_MS = 20 * 60_000;
const IMDB_TGZ: PinnedUrl = {
  url: "https://event.cwi.nl/da/job/imdb.tgz",
  sha256: "25f9d893c54f903366e0c263f88db0d429dbc2b159d4987ebc1e203242a7e988",
};
const PARSEVAL_REPO = "sfu-db/ParSEval";
const PARSEVAL_SCHEMA_DIR = "sfu-db/ParSEval/example/postgres/schema";
const DBOLYMPICS_REPO = "dbolympics/dbolympics";
const REFERENCE_DIR = "workload/results/sf1/through-2025-Q4";
const OPTIMIZE_QUESTION =
  "Rewrite the baseline query so that it returns exactly the same result with less work on PostgreSQL 17.";
// cargo reads none of these; workload alone is 2,056 files of queries and reference results.
const UNCOPIED_CRATE_ENTRIES: ReadonlySet<string> = new Set(["target", ".git", "workload"]);

type SourceEdit = { readonly file: string; readonly from: string; readonly to: string };

// Upstream does not compile: these sites pass rng.pick's &&str where &str is expected. Dereferencing
// draws the same random numbers, so the data still matches the reference CSVs.
const DBOLYMPICS_EDITS: readonly SourceEdit[] = (
  [
    ["src/sim/people.rs", "Device::Desktop => rng.pick(DESKTOP),"],
    ["src/sim/people.rs", "Device::Mobile => rng.pick(MOBILE),"],
    ["src/sim/people.rs", "Device::Tablet => rng.pick(TABLET),"],
    ["src/sim/merchant.rs", "d.push_str(rng.pick(&["],
  ] as const
).map(([file, from]) => ({ file, from, to: from.replace("rng.pick(", "*rng.pick(") }));

// ParSEval's dsb and so pairs have no public data generator, so only these three load.
const PARSEVAL_DATABASES: Readonly<
  Record<string, { ddl: string; ri: string | null; data: string }>
> = {
  tpch: { ddl: "dss.sql", ri: "dss_ri.sql", data: "tpch" },
  tpcds: { ddl: "tpcds.sql", ri: "tpcds_ri.sql", data: "tpcds" },
  imdb_job: { ddl: "imdb_job.sql", ri: null, data: "imdb" },
};

// DuckDB's dsdgen spells store.s_tax_percentage; ParSEval's DDL keeps the TPC-DS spec's misspelling.
const DUCKDB_GENERATORS: Readonly<Record<string, string>> = {
  tpch: "CALL dbgen(sf=1);",
  tpcds: "CALL dsdgen(sf=1); ALTER TABLE store RENAME COLUMN s_tax_percentage TO s_tax_precentage;",
};

// dbolympics' standard-SQL defaults, keyed by signature as in its bench/src/dialect.rs. PostgreSQL
// has no DISTINCT window aggregates, so count_distinct_over takes the dense-rank form shown there.
const POSTGRES_DIALECT: Readonly<Record<string, string>> = {
  "date_diff_days(a, b)": "(CAST({b} AS DATE) - CAST({a} AS DATE))",
  "year_month(x)": "to_char({x}, 'YYYY-MM')",
  "date_trunc(unit, x)": "date_trunc({unit}, {x})",
  "fetch_first(n)": "FETCH FIRST {n} ROWS ONLY",
  "bool_or(x)": "BOOL_OR({x})",
  "percentile_cont(p, x)": "PERCENTILE_CONT({p}) WITHIN GROUP (ORDER BY {x})",
  "percentile_cont_filter(p, x, condition)":
    "PERCENTILE_CONT({p}) WITHIN GROUP (ORDER BY {x}) FILTER (WHERE {condition})",
  "string_agg_sorted(x, sep)": "STRING_AGG({x}, {sep} ORDER BY {x})",
  "string_agg_distinct_sorted(x, sep)": "STRING_AGG(DISTINCT {x}, {sep} ORDER BY {x})",
  "count_distinct_pair(a, b)": "COUNT(DISTINCT ({a}, {b}))",
  "equals_any(x, arr)":
    "{x} IN (SELECT dbo_unnest.dbo_element FROM UNNEST({arr}) AS dbo_unnest(dbo_element))",
  "add_minutes(ts, n)": "{ts} + {n} * INTERVAL '1 minute'",
  "whole_days_between(a, b)": "EXTRACT(DAY FROM {b} - {a})",
  "timestamp_midpoint(a, b)": "{a} + ({b} - {a}) * 0.5",
  "seconds_between(a, b)": "CAST(EXTRACT(EPOCH FROM ({b} - {a})) AS NUMERIC(18,6))",
  "divide_int(a, b)": "{a} / {b}",
  "divide_decimal(a, b)": "{a} / {b}",
  "count_distinct_over(x, window)":
    "(DENSE_RANK() OVER ({window} ORDER BY {x} ASC NULLS FIRST) + DENSE_RANK() OVER ({window} ORDER BY {x} DESC NULLS LAST) - 1 - MAX(CASE WHEN {x} IS NULL THEN 1 ELSE 0 END) OVER ({window}))",
};

const TEMPLATES = new Map(
  Object.entries(POSTGRES_DIALECT).map(([signature, text]) => {
    const [name = "", params = ""] = signature.slice(0, -1).split("(");
    return [name, { params: params.split(", "), text }] as const;
  }),
);

const RENDER_TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\{\{|\}\}|[()[\],]/g;

function splitArguments(body: string, where: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let from = 0;
  for (const token of body.matchAll(RENDER_TOKEN)) {
    if (token[0] === "(" || token[0] === "[") depth += 1;
    if (token[0] === ")" || token[0] === "]") depth -= 1;
    if (depth < 0) throw new Error(`${where}: unbalanced parentheses`);
    if (depth === 0 && token[0] === ",") {
      args.push(body.slice(from, token.index).trim());
      from = token.index + 1;
    }
  }
  if (depth !== 0) throw new Error(`${where}: unbalanced parentheses`);
  return [...args, body.slice(from).trim()];
}

function expandPlaceholder(body: string): string {
  const call = /^\s*([a-z_]+)\s*\(([\s\S]*)\)\s*$/.exec(body);
  const [name = "", inner = ""] = call?.slice(1) ?? [];
  const args = splitArguments(inner, `{{${body}}}`);
  const template = TEMPLATES.get(name);
  if (call === null || template?.params.length !== args.length) {
    throw new Error(`unknown placeholder {{${body.trim()}}} with ${args.length} arguments`);
  }
  return template.text.replace(/\{([a-z]+)\}/g, (whole, param: string) => {
    const arg = args[template.params.indexOf(param)] ?? whole;
    return param === "window" ? arg.replace(/^\(([\s\S]*)\)$/, "$1").trim() : arg;
  });
}

// Expands innermost placeholders first, skipping any `{{` inside strings, identifiers or comments.
export function renderDbolympics(sql: string): string {
  let text = sql;
  for (;;) {
    const marks = [...text.matchAll(RENDER_TOKEN)].filter((t) => t[0] === "{{" || t[0] === "}}");
    const close = marks.findIndex((mark) => mark[0] === "}}");
    if (close < 0 && marks.length > 0) throw new Error("'{{' without '}}'");
    if (close < 0) return text;
    const open = marks.slice(0, close).findLast((mark) => mark[0] === "{{");
    const end = marks[close]?.index ?? 0;
    if (open === undefined) throw new Error("'}}' without '{{'");
    const body = text.slice(open.index + 2, end);
    text = `${text.slice(0, open.index)}${expandPlaceholder(body)}${text.slice(end + 2)}`;
  }
}

async function parsevalData(
  context: IngestContext,
  data: string,
): Promise<{ dir: string; layout: CsvLayout }> {
  const dir = path.join(context.cacheDir, "parseval", data);
  if (data === "imdb") {
    const csvDir = await cached(path.join(dir, "csv"), async (tmp) => {
      const tgz = await fetchPinned(context, IMDB_TGZ, path.join(dir, "imdb.tgz"));
      await mkdir(tmp, { recursive: true });
      await runChecked(context, {
        argv: ["tar", "-xzf", tgz, "-C", tmp],
        cwd: dir,
        timeoutMs: UNTAR_TIMEOUT_MS,
      });
    });
    return { dir: csvDir, layout: "backslash_escaped" };
  }
  const generate = DUCKDB_GENERATORS[data];
  if (generate === undefined) throw new Error(`parseval: no DuckDB generator for ${data}`);
  const csvDir = await cached(path.join(dir, "csv"), (tmp) => {
    const sql = `INSTALL ${data}; LOAD ${data}; ${generate} EXPORT DATABASE ${quoteLiteral(tmp)} (FORMAT csv, HEADER true);`;
    return runChecked(context, {
      argv: ["duckdb", "-c", sql],
      cwd: dir,
      timeoutMs: DUCKDB_TIMEOUT_MS,
    });
  });
  return { dir: csvDir, layout: "header" };
}

async function ingestParseval(context: IngestContext): Promise<TrackIngest> {
  const tasks: TaskDraft[] = [];
  const quarantined: Quarantine[] = [];
  for (const pair of await readParsevalPairs(context.corpusDir)) {
    const id = brandTaskId(`parseval:${pair.database}:${pair.valId}`);
    if (!pair.equivalent) continue;
    if (!(pair.database in PARSEVAL_DATABASES)) {
      quarantined.push({ id, reason: `parseval: no data generator for ${pair.database}` });
      continue;
    }
    const faster = pair.speedup > 1 ? pair.rewrittenSql : pair.originalSql;
    const slower = faster === pair.rewrittenSql ? pair.originalSql : pair.rewrittenSql;
    tasks.push({
      id,
      track: "optimize",
      dbId: brandDbId(`parseval_${pair.database}`),
      question: OPTIMIZE_QUESTION,
      evidence: null,
      goldSql: [faster, slower],
      baselineSql: pair.originalSql,
      difficulty: null,
      efficiency: "always",
      requiredTag: null,
      referenceRows: null,
      source: {
        repo: PARSEVAL_REPO,
        path: "example/postgres/GPT-5.4 (1).csv",
        id: `${pair.database}:${pair.valId}`,
      },
    });
  }
  const used = [...new Set(tasks.map((task) => task.dbId.slice("parseval_".length)))].sort();
  const databases: DatabasePlan[] = [];
  for (const name of used) {
    const spec = PARSEVAL_DATABASES[name];
    if (spec === undefined) continue;
    const schema = (file: string) =>
      gateScript(
        path.join(context.corpusDir, PARSEVAL_SCHEMA_DIR, file),
        path.join(context.cacheDir, "parseval", "schema", file),
      );
    const ddl = await schema(spec.ddl);
    const ri = spec.ri === null ? [] : [await schema(spec.ri)];
    const data = await parsevalData(context, spec.data);
    const copy = await copyScript(
      path.join(context.cacheDir, "parseval", `${name}.copy.sql`),
      data.dir,
      data.layout,
    );
    databases.push({ dbId: brandDbId(`parseval_${name}`), scripts: [ddl, copy, ...ri] });
  }
  return { databases, tasks, quarantined, notes: [] };
}

export async function copyPatchedCrate(
  source: string,
  dest: string,
  edits: readonly SourceEdit[],
): Promise<void> {
  const filter = (from: string) => !UNCOPIED_CRATE_ENTRIES.has(path.relative(source, from));
  await cp(source, dest, { recursive: true, filter });
  for (const edit of edits) {
    const file = path.join(dest, edit.file);
    const parts = (await Bun.file(file).text()).split(edit.from);
    if (parts.length !== 2) {
      const found = `found it ${parts.length - 1} times`;
      const target = JSON.stringify(edit.from);
      throw new Error(`${path.join(source, edit.file)}: expected ${target} once, ${found}`);
    }
    await Bun.write(file, parts.join(edit.to));
  }
}

async function dbolympicsCsv(context: IngestContext, repo: string): Promise<string> {
  const dir = path.join(context.cacheDir, "dbolympics");
  const step = (timeoutMs: number, argv: (tmp: string) => string[]) => (tmp: string) =>
    runChecked(context, { argv: argv(tmp), cwd: dir, timeoutMs });
  const crate = await cached(path.join(dir, "crate"), (tmp) =>
    copyPatchedCrate(repo, tmp, DBOLYMPICS_EDITS),
  );
  const manifest = path.join(crate, "Cargo.toml");
  const build = ["cargo", "build", "--release", "--locked", "--bin", "dbolympics"];
  const target = await cached(
    path.join(dir, "target"),
    step(CARGO_BUILD_TIMEOUT_MS, (tmp) => [
      ...build,
      "--manifest-path",
      manifest,
      "--target-dir",
      tmp,
    ]),
  );
  const bin = path.join(target, "release", "dbolympics");
  const data = await cached(
    path.join(dir, "sf1"),
    step(GENERATE_TIMEOUT_MS, (tmp) => [bin, "generate", "--sf", "1", "--out", tmp]),
  );
  const arrays = await cached(
    path.join(dir, "sf1-arrays"),
    step(GENERATE_TIMEOUT_MS, (tmp) => [bin, "pgarrays", "--arrays-only", data, tmp]),
  );
  return cached(path.join(dir, "csv"), async (tmp) => {
    await mkdir(tmp, { recursive: true });
    const tables = (await readdir(data, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    const withArrays = new Set(await readdir(arrays));
    const copies = tables.sort().map((table) => {
      const source = path.join(withArrays.has(table) ? arrays : data, table, "*.parquet");
      const target = path.join(tmp, `${table}.csv`);
      return `COPY (SELECT * FROM read_parquet(${quoteLiteral(source)})) TO ${quoteLiteral(target)} (FORMAT csv, HEADER true);`;
    });
    const script = ["SET TimeZone = 'UTC';", ...copies].join("\n");
    await step(DUCKDB_TIMEOUT_MS, () => ["duckdb", "-c", script])(tmp);
  });
}

async function dbolympicsTasks(repo: string, dbId: DbId): Promise<TaskDraft[]> {
  const catalogFile = path.join(repo, "workload/catalog.json");
  const entries = jsonField(await Bun.file(catalogFile).json(), "entries", catalogFile);
  if (!Array.isArray(entries)) throw new Error(`${catalogFile}: expected an entries list`);
  const questions = new Map(
    entries.map((entry: unknown) => [
      jsonString(entry, "id", catalogFile),
      jsonString(entry, "question", catalogFile),
    ]),
  );
  const files = await globFiles(path.join(repo, "workload/queries"), "q[0-9][0-9][0-9].sql");
  return Promise.all(
    files.map(async (file) => {
      const name = path.basename(file, ".sql");
      const sql = renderDbolympics(await Bun.file(file).text()).trim();
      const reference = parseCsv(
        await Bun.file(path.join(repo, REFERENCE_DIR, `${name}.csv`)).text(),
      );
      return {
        id: brandTaskId(`dbolympics:${name}`),
        track: "optimize",
        dbId,
        question: OPTIMIZE_QUESTION,
        evidence: questions.get(name) ?? null,
        goldSql: [sql],
        baselineSql: sql,
        difficulty: null,
        efficiency: "always",
        requiredTag: "joins>=3",
        referenceRows: reference,
        source: { repo: DBOLYMPICS_REPO, path: `workload/queries/${name}.sql`, id: name },
      } satisfies TaskDraft;
    }),
  );
}

export async function ingestTrack4(context: IngestContext): Promise<TrackIngest> {
  const repo = path.join(context.corpusDir, DBOLYMPICS_REPO);
  const ddl = await gateScript(
    path.join(repo, "schema/ddl/postgres.sql"),
    path.join(context.cacheDir, "dbolympics", "postgres.sql"),
  );
  const parseval = await ingestParseval(context);
  const dbId = brandDbId("dbolympics_sf1");
  const csvDir = await dbolympicsCsv(context, repo);
  const copy = await copyScript(
    path.join(context.cacheDir, "dbolympics", "copy.sql"),
    csvDir,
    "header",
  );
  return {
    databases: [...parseval.databases, { dbId, scripts: [ddl, copy] }],
    tasks: [...parseval.tasks, ...(await dbolympicsTasks(repo, dbId))],
    quarantined: parseval.quarantined,
    notes: [],
  };
}
