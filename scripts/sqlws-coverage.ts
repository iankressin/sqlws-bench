import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { scan } from "libpg-query";
import { readRunFile } from "../src/grader/run-files.ts";
import { execHostTool } from "../src/sandbox/sbx.ts";
import type { DbId } from "../src/types/ids.ts";
import { list, node, str } from "../src/types/json.ts";
import type { TaskSpec } from "../src/types/task.ts";
import type { TrialRecord } from "../src/types/trial.ts";

const CACHE = ".cache/sqlws";
const SCHEMAS = path.join(CACHE, "schemas");
const CHECK_TIMEOUT_MS = 60_000;
const INTROSPECTION_TIMEOUT_MS = 60_000;
const PARALLEL_CHECKS = 6;
const RAW_RUN = "runs/2026-12-15T03-46-14-814Z-full-raw";
const LAW = "-- @law unique(zz_nope)\n";
const SPECIAL_SCHEMAS: ReadonlyMap<string, string> = new Map([
  ["defog_ewallet", "consumer_div"],
  ["postgres_air", "postgres_air"],
]);

export function candidates(tasks: readonly TaskSpec[], trials: readonly TrialRecord[]) {
  const byTask = new Map(trials.map((t) => [t.taskId, t.ledger.submission]));
  if (byTask.size !== trials.length) throw new Error("multiple trials per task");
  return tasks.flatMap(({ id, track, dbId, goldSql }) => {
    if (track === "optimize") return [];
    const submission = byTask.get(id);
    if (!submission) throw new Error(`missing trial for ${id}`);
    const jobs = [{ id, track, dbId, source: "reference", sql: goldSql[0] }];
    if (submission.kind !== "none")
      jobs.push({ id, track, dbId, source: "haiku", sql: submission.sql });
    return jobs;
  });
}

export function diagnostic(code: number, output: string) {
  if (code !== 2) throw new Error(`unexpected sqlws exit ${code}`);
  const first = output.match(/^\s*×\s+(.+)$/m)?.[1]?.trim();
  if (!first) throw new Error(`missing sqlws diagnostic: ${output}`);
  const law = /\[.*?:1:4\]/.test(output);
  return first === "unknown column `zz_nope`" && law ? "accepted" : first;
}

export async function tailProbe(sql: string) {
  const tokens = (await scan(sql)).tokens;
  let depth = 0;
  let start: number | undefined;
  let kind: "order" | "slice" = "order";
  for (const token of tokens) {
    if (token.text === "(") depth++;
    if (token.text === ")") depth--;
    if (depth !== 0 || token.keywordKind === 0) continue;
    const word = token.text.toUpperCase();
    if (word === "ORDER") start ??= token.start;
    if (["LIMIT", "OFFSET", "FETCH"].includes(word)) {
      start ??= token.start;
      kind = "slice";
    }
  }
  if (start === undefined) return null;
  return { kind, sql: Buffer.from(sql).subarray(0, start).toString().trimEnd() };
}

type Job = ReturnType<typeof candidates>[number];
type Probe = { binary: string; dir: string; diagnose: boolean };
const schemaPath = (dbId: DbId) => path.join(SCHEMAS, dbId + ".toml");

async function buildSchema(dbId: DbId, psql: readonly string[], script: Uint8Array) {
  const read = async (options: string[]) => {
    const child = Bun.spawn([...psql, "-X", "-d", dbId, ...options], {
      stdin: script,
      stdout: "pipe",
      stderr: "pipe",
      timeout: INTROSPECTION_TIMEOUT_MS,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (code !== 0 || !stdout.includes("[[tables]]"))
      throw new Error(`introspect ${dbId}: ${stderr}`);
    return stdout;
  };
  const extra = SPECIAL_SCHEMAS.get(dbId);
  const options: string[] = [];
  if (extra) {
    const catalog = node(Bun.TOML.parse(await read(["-v", "schemas=" + extra])), dbId);
    const names = list(
      catalog,
      "tables",
      (value, at) => extra + "." + str(node(value, at), "name"),
    );
    options.push("-v", "include=" + names.join(","));
  }
  await Bun.write(schemaPath(dbId), await read(options));
}

async function measure(job: Job, index: number, probe: Probe) {
  const { sql, ...key } = job;
  const file = path.join(probe.dir, index + ".sql");
  const check = async (query: string) => {
    await Bun.write(file, LAW + query + "\n");
    const argv = [probe.binary, "check", "--schema", schemaPath(job.dbId), file];
    const result = await execHostTool({ argv, cwd: process.cwd(), timeoutMs: CHECK_TIMEOUT_MS });
    return diagnostic(result.exitCode, result.stderr + result.stdout);
  };
  const result = await check(sql);
  const tail = probe.diagnose && result !== "accepted" ? await tailProbe(sql) : null;
  const stripped = tail && { kind: tail.kind, result: await check(tail.sql) };
  return { ...key, result, stripped };
}

type Row = Awaited<ReturnType<typeof measure>>;

function report(rows: readonly Row[], source: string) {
  const group = rows.filter((row) => row.source === source);
  const accepted = group.filter((row) => row.result === "accepted").length;
  console.log(`${source}: ${accepted}/${group.length}`);
  const counts = new Map<string, number>();
  for (const row of group) {
    if (row.result === "accepted") continue;
    const reason = row.result.replace("unsupported SQL construct: ", "");
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  for (const [reason, n] of [...counts].sort((a, b) => b[1] - a[1]))
    console.log(`  ${n} ${reason}`);
  for (const kind of ["order", "slice"]) {
    const extra = group.filter(
      ({ stripped }) => stripped?.kind === kind && stripped.result === "accepted",
    );
    if (extra.length) console.log(`  diagnostic only: ${extra.length} more without outer ${kind}`);
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      sqlws: { type: "string" },
      run: { type: "string", default: RAW_RUN },
      diagnose: { type: "boolean", default: false },
    },
  });
  if (!values.sqlws)
    throw new Error(
      "usage: bun scripts/sqlws-coverage.ts --sqlws WORKTREE [--run DIR] [--diagnose] [-- psql ...]",
    );
  const root = path.resolve(values.sqlws);
  const binary = path.join(root, "target/debug/sqlws");
  const [tasks, trials] = await Promise.all([
    readRunFile(values.run, "tasks"),
    readRunFile(values.run, "trials"),
  ]);
  if (!tasks.ok) throw new Error(tasks.error.message);
  if (!trials.ok) throw new Error(trials.error.message);
  const jobs = candidates(tasks.value.tasks, trials.value);
  const script = await Bun.file(path.join(root, "skills/sqlws-schema/introspect.sql")).bytes();
  const digest = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(binary).bytes())
    .digest("hex");
  const psql = positionals.length ? positionals : ["psql"];
  await mkdir(SCHEMAS, { recursive: true });
  for (const db of new Set(jobs.map((j) => j.dbId))) await buildSchema(db, psql, script);
  const dir = await mkdtemp(path.join(CACHE, "queries-"));
  const rows: Row[] = [];
  try {
    const probe = { binary, dir, diagnose: values.diagnose };
    for (let start = 0; start < jobs.length; start += PARALLEL_CHECKS) {
      const batch = jobs.slice(start, start + PARALLEL_CHECKS);
      rows.push(
        ...(await Promise.all(batch.map((job, index) => measure(job, start + index, probe)))),
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const output = { run: values.run, binarySha256: digest, rows };
  const file = path.join(CACHE, "coverage.json");
  await Bun.write(file, JSON.stringify(output, null, 2) + "\n");
  console.log(`${file} (sqlws sha256 ${digest})`);
  for (const source of ["haiku", "reference"]) report(rows, source);
}
if (import.meta.main) await main();
