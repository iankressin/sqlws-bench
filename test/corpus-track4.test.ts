import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as M from "../src/corpus/manifest.ts";
import * as P from "../src/corpus/prepare.ts";
import { copyPatchedCrate, ingestTrack4 } from "../src/corpus/track4.ts";
import type { Result } from "../src/types/result.ts";
import type { DatabaseAdmin, DbError, DialectAdapter, WorkMetrics } from "../src/types/dialect.ts";

const CORPUS = path.resolve(import.meta.dir, "../../corpus");
const scratch: string[] = [];
const ok = <V>(value: V): Result<V, never> => ({ ok: true, value });
const refuse = (): Promise<never> => Promise.reject(new Error("unexpected external call"));
const failure = (work: Promise<unknown>): Promise<string> => work.then(String, String);

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sqlbench-track4-"));
  scratch.push(dir);
  return dir;
}

function context(cacheDir: string, ports: Partial<M.IngestContext> = {}): M.IngestContext {
  return { corpusDir: CORPUS, cacheDir, download: refuse, run: refuse, ...ports };
}

// Stands in for duckdb, cargo and the dbolympics binary, writing just enough for ingest to proceed.
function fakeTools(
  cacheDir: string,
  calls: string[] = [],
  scripts: string[] = [],
): M.ProcessRunner {
  const fakes: Readonly<Record<string, (args: readonly string[]) => Promise<unknown>>> = {
    duckdb: async ([, script = ""]) => {
      scripts.push(script);
      for (const m of script.matchAll(/EXPORT DATABASE '([^']+)'/g))
        await Bun.write(path.join(m[1] ?? "", "nation.csv"), "n_nationkey,n_name\n0,ALGERIA\n");
      for (const m of script.matchAll(/ TO '([^']+)'/g)) await Bun.write(m[1] ?? "", "code\nx\n");
    },
    cargo: (args) => Bun.write(path.join(args.at(-1) ?? "", "release/dbolympics"), String(args)),
    generate: (args) => mkdir(path.join(args[4] ?? "", "user_statuses"), { recursive: true }),
    pgarrays: (args) => mkdir(args[3] ?? "", { recursive: true }),
  };
  const imdb = Bun.write(
    path.join(cacheDir, "parseval/imdb/csv/aka_name.csv"),
    '1,2,"S, J",,a,b\n',
  );
  return async ({ argv }) => {
    await imdb;
    const [tool = "", ...args] = argv;
    const name = path.basename(tool) === "dbolympics" ? (args[0] ?? "") : tool;
    calls.push(name);
    await fakes[name]?.(args);
    return ok(undefined);
  };
}

const NO_FEATURES = {
  tables: [],
  orderByKeys: [],
  literals: [],
  features: [],
  environmentReads: [],
  hasLimit: false,
};
const TIMEOUT: Result<never, DbError> = {
  ok: false,
  error: { kind: "timeout", message: "canceling statement" },
};
const PAGES = (logicalWork: number, execMs = 1): WorkMetrics => ({
  logicalWork,
  workUnit: "pages_8kb",
  execMs,
  diskSpill: false,
  planWarnings: [],
});

function fakeAdapter(ports: Partial<DialectAdapter>): DialectAdapter {
  return {
    dialect: "postgres",
    parseAndValidateSelect: async () => ok(NO_FEATURES),
    executeReadOnly: async () =>
      ok({ table: { columns: [], rows: [] }, truncated: false, execMs: 1 }),
    introspectSchema: refuse,
    explainOnly: refuse,
    profileEfficiency: async () => ok(PAGES(600)),
    evalOnSyntheticInstance: refuse,
    close: async () => {},
    ...ports,
  };
}

const goldOf = (drafts: readonly M.TaskDraft[], id: string): readonly string[] =>
  drafts.find((d) => d.id === id)?.goldSql ?? [];

// Ingests Track 4 into a fresh cache, then prepares it through the given adapter.
async function prepareTrack4(
  adapter: (drafts: readonly M.TaskDraft[]) => DialectAdapter,
): Promise<{ drafts: readonly M.TaskDraft[]; report: P.PrepareReport }> {
  const cacheDir = await tempDir();
  const run = fakeTools(cacheDir);
  const { tasks: drafts } = await ingestTrack4(context(cacheDir, { run }));
  const admin: DatabaseAdmin = {
    buildDatabase: async () => ok(undefined),
    close: async () => {},
  };
  const tasksFile = path.join(cacheDir, "tasks.jsonl");
  const options = { corpusDir: CORPUS, cacheDir, tasksFile, tracks: ["optimize" as const] };
  const deps = { adapter: adapter(drafts), admin, download: refuse, run };
  return { drafts, report: await P.prepareCorpus(options, deps) };
}

afterAll(async () => {
  await Promise.all(scratch.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("a crate copy leaves out target, .git and workload; each edit must match once", async () => {
  const dir = await tempDir();
  const crate = path.join(dir, "crate");
  const main = `fn pick<'a, T>(xs: &'a [T]) -> &'a T { &xs[0] }
fn agent() -> &'static str {
    match 0 {
        _ => pick(&["a"]),
    }
}
fn main() { print!("{}", agent()); }
`;
  const files = {
    "Cargo.toml": "",
    "src/main.rs": main,
    "target/x": "",
    ".git/x": "",
    "workload/x": "",
  };
  await Promise.all(
    Object.entries(files).map(([file, text]) => Bun.write(`${crate}/${file}`, text)),
  );
  const edit = { file: "src/main.rs", from: "_ => pick(", to: "_ => *pick(" };
  const copy = path.join(dir, "copy");
  await copyPatchedCrate(crate, copy, [edit]);
  const copied = await Array.fromAsync(new Bun.Glob("**").scan({ cwd: copy, dot: true }));
  expect(copied.sort()).toEqual(["Cargo.toml", "src/main.rs"]);
  const patched = main.replace(edit.from, edit.to);
  expect(await Bun.file(path.join(copy, "src/main.rs")).text()).toBe(patched);
  expect(await Bun.file(path.join(crate, "src/main.rs")).text()).toBe(main);
  for (const [from, times] of [
    ["_ => *pick(", 0],
    ["fn ", 3],
  ] as const) {
    const bad = copyPatchedCrate(crate, path.join(dir, `bad${times}`), [{ ...edit, from }]);
    const message = `main.rs: expected "${from}" once, found it ${times} times`;
    expect(await failure(bad)).toContain(message);
  }
});

describe.if(existsSync(path.join(CORPUS, "dbolympics")))("against the upstream corpus", () => {
  test("Track 4 runs each external step once and reuses the cache after", async () => {
    const cacheDir = await tempDir();
    const calls: string[] = [];
    const scripts: string[] = [];
    const run = fakeTools(cacheDir, calls, scripts);
    const first = await ingestTrack4(context(cacheDir, { run }));
    expect(await ingestTrack4(context(cacheDir, { run }))).toEqual(first);
    expect(calls.join(" ")).toBe("duckdb duckdb cargo generate pgarrays duckdb");
    expect(scripts.find((s) => s.includes("dsdgen"))).toContain(
      "RENAME COLUMN s_tax_percentage TO s_tax_precentage",
    );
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

  test("a fastest gold past the grader's limit gets one more run; a slower gold gets none", async () => {
    const runs = new Map<string, number>();
    const { drafts, report } = await prepareTrack4((drafts) => {
      const slow = new Set([
        goldOf(drafts, "parseval:tpch:53")[0],
        goldOf(drafts, "parseval:tpch:54")[1],
      ]);
      const hung = goldOf(drafts, "parseval:tpch:55")[1];
      return fakeAdapter({
        executeReadOnly: async (_db, sql, caps) => {
          runs.set(sql, (runs.get(sql) ?? 0) + 1);
          return sql === hung || (slow.has(sql) && caps.timeoutMs < 31_000)
            ? TIMEOUT
            : ok({ table: { columns: [], rows: [] }, truncated: false, execMs: 31_000 });
        },
      });
    });
    const reason = (id: string) => report.quarantined.find((q) => q.id === id)?.reason;
    expect([reason("parseval:tpch:53"), reason("parseval:tpch:55")]).toEqual([
      "gold 1 runs past the grader's 30000 ms submission limit",
      "gold 2 failed: canceling statement",
    ]);
    expect(report.manifest.tasks.some((t) => t.id === "parseval:tpch:54")).toBe(true);
    const goldRuns = (id: string) => goldOf(drafts, id).map((sql) => runs.get(sql));
    expect([goldRuns("parseval:tpch:53")[0], goldRuns("parseval:tpch:55")[1]]).toEqual([2, 1]);
  });

  test("headroom profiles a baseline once when it reads 500 pages, warm only when it reads fewer", async () => {
    const calls: { readonly sql: string; readonly token: string }[] = [];
    const { report } = await prepareTrack4(() =>
      fakeAdapter({
        profileEfficiency: async (_db, sql, options) => {
          const pages = sql.includes("lineitem") ? 600 : 100;
          const runs = `${options.warmupRuns}+${options.measuredRuns}`;
          calls.push({ sql, token: `${pages >= 500 ? "many" : "few"}:${runs}` });
          return ok(PAGES(pages, options.warmupRuns > 0 ? 30 : 1));
        },
      }),
    );
    const tokens = calls.map((c) => c.token).join(" ");
    expect(tokens).toMatch(/^((many:1\+1|few:1\+1 few:1\+3)( |$))+$/);
    expect([tokens.includes("many:1+1"), tokens.includes("few:1+3")]).toEqual([true, true]);
    const warm = calls.flatMap((c, i) =>
      c.token === "few:1+3" ? [calls[i - 1]?.sql === c.sql] : [],
    );
    expect(warm.every(Boolean)).toBe(true);
    expect(report.quarantined.filter((q) => q.reason.includes("headroom"))).toEqual([]);
  });

  test("headroom counts warm pages: 505 cold and 498 warm falls short of 500", async () => {
    const { report } = await prepareTrack4(() =>
      fakeAdapter({
        // A profile's first run reads 505 pages cold; the runs after it read 498 warm.
        profileEfficiency: async (_db, _sql, options) =>
          ok(PAGES(options.warmupRuns > 0 ? 498 : 505)),
      }),
    );
    expect(report.manifest.tasks.map((t) => t.id)).toEqual([]);
    const reasons = report.quarantined.map((q) => q.reason);
    expect(reasons).toContain("baseline below headroom: 498 pages, 1 ms");
  });

  test("prepare runs 4 gold checks at once, times only alone, and reports drops in draft order", async () => {
    const busy = { gold: 0, profiles: 0, peak: 0, overlaps: 0, crowded: 0 };
    const { drafts, report } = await prepareTrack4(() =>
      fakeAdapter({
        // Under the grader's cap, a query times out whenever another one runs beside it.
        executeReadOnly: async (_db, sql, caps) => {
          const company = busy.gold;
          busy.peak = Math.max(busy.peak, (busy.gold += 1));
          await Bun.sleep(sql.length % 3);
          busy.gold -= 1;
          const crowded = caps.timeoutMs < 31_000 && company + busy.gold > 0;
          busy.crowded += crowded ? 1 : 0;
          return crowded
            ? TIMEOUT
            : ok({ table: { columns: [], rows: [] }, truncated: false, execMs: 1 });
        },
        profileEfficiency: async () => {
          busy.overlaps += busy.gold + busy.profiles;
          busy.profiles += 1;
          await Bun.sleep(1);
          busy.profiles -= 1;
          return ok(PAGES(600));
        },
      }),
    );
    expect([busy.peak, busy.overlaps]).toEqual([4, 0]);
    expect(busy.crowded).toBeGreaterThan(0);
    expect(report.quarantined.filter((q) => q.reason.includes("submission limit"))).toEqual([]);
    const dropped = report.quarantined.map((q) => q.id).filter((id) => id.startsWith("dbolympics"));
    expect(dropped.length).toBe(409);
    expect(dropped).toEqual(drafts.map((d) => d.id).filter((id) => id.startsWith("dbolympics")));
  });
});
