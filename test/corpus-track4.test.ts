import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as M from "../src/corpus/manifest.ts";
import { copyPatchedCrate, ingestTrack4 } from "../src/corpus/track4.ts";
import type * as T from "../src/types.ts";

const CORPUS = path.resolve(import.meta.dir, "../../corpus");
const scratch: string[] = [];
const ok = <V>(value: V): T.Result<V, never> => ({ ok: true, value });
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
});
