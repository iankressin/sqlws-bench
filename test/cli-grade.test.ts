import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gradeRun, type ScorerCase, verifyScorerAgainstCorpus } from "../src/grader/pipeline.ts";
import { readGradeRecords } from "../src/grader/grade-records.ts";
import * as RunFiles from "../src/grader/run-files.ts";
import type * as T from "../src/types.ts";
import type { RunConfigSnapshot } from "../src/types/run.ts";
import { isDbId, isRunId, isTaskId } from "../src/types.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

// rows is the result on the task database and synthetic the result on every synthetic instance.
interface FakeQuery {
  readonly rows: readonly string[];
  readonly synthetic?: readonly string[];
  readonly error?: T.DbError;
  readonly pages?: number;
  readonly tables?: readonly string[];
}

const DB = brand(isDbId, "shop");
const TIMEOUT: T.DbError = { kind: "timeout", message: "ran past 30 s" };
const QUERIES: Readonly<Record<string, FakeQuery>> = {
  gold: { rows: ["Alice"], pages: 40 },
  fast: { rows: ["Alice"], pages: 10 },
  slow: { rows: ["Alice"], pages: 40 },
  fastest: { rows: ["Alice"], pages: 5 },
  lucky: { rows: ["Alice"], synthetic: ["NaN"] },
  cheat: { rows: ["Alice"], tables: [] },
  doubled: { rows: ["Alice", "Alice"] },
  wrong: { rows: ["Bob"] },
  broken: { rows: [], error: { kind: "runtime", message: "division by zero" } },
  endless: { rows: [], error: TIMEOUT },
  unprofilable: { rows: ["Alice"] },
};
const COLUMN: T.ColumnSchema = {
  name: "name",
  sqlType: "text",
  kind: "text",
  notNull: true,
  comment: null,
  enumValues: null,
};
const TABLE: T.TableSchema = {
  schema: "public",
  name: "t",
  comment: null,
  columns: [COLUMN],
  primaryKey: [],
  foreignKeys: [],
  ruleSql: ["ALTER TABLE %s ADD CHECK ((name <> ''::text))"],
};
const CATALOG: T.SchemaCatalog = { dbId: DB, ddl: "CREATE TABLE t (name text);", tables: [TABLE] };

// "NaN" stands for a float cell that JSON cannot hold.
function tableOf(names: readonly string[]): T.CanonicalTable {
  const cell = (value: string): T.CanonicalValue =>
    value === "NaN" ? { kind: "float", value: Number.NaN } : { kind: "text", value };
  return { columns: [{ name: "name", kind: "text" }], rows: names.map((name) => [cell(name)]) };
}

interface Probe {
  profiled: string[];
  inFlight: number;
  maxInFlight: number;
  options: T.ProfileOptions[];
}

function fakeAdapter(probe: Probe): T.DialectAdapter {
  const unused = (): Promise<never> => Promise.reject(new Error("the grader must not call this"));
  const known = (sql: string): FakeQuery | undefined => QUERIES[sql];
  return {
    dialect: "postgres",
    parseAndValidateSelect: (sql) => {
      const query = known(sql);
      if (query === undefined) {
        return Promise.resolve({ ok: false, error: { reason: "syntax", message: `near ${sql}` } });
      }
      const tables = query.tables ?? ["t"];
      const ast = {
        tables,
        orderByKeys: [],
        hasLimit: false,
        literals: [],
        features: [],
        environmentReads: [],
      };
      return Promise.resolve({ ok: true, value: ast });
    },
    introspectSchema: () => Promise.resolve(CATALOG),
    executeReadOnly: (_dbId, sql) => {
      const query = known(sql);
      if (query?.error !== undefined) return Promise.resolve({ ok: false, error: query.error });
      const table = tableOf(query?.rows ?? []);
      return Promise.resolve({ ok: true, value: { table, truncated: false, execMs: 1 } });
    },
    explainOnly: unused,
    profileEfficiency: async (_dbId, sql, options) => {
      probe.inFlight += 1;
      probe.maxInFlight = Math.max(probe.maxInFlight, probe.inFlight);
      probe.profiled.push(sql);
      probe.options.push(options);
      await Bun.sleep(1);
      probe.inFlight -= 1;
      const pages = known(sql)?.pages;
      if (pages === undefined) return { ok: false, error: TIMEOUT };
      const cost = { logicalWork: pages, execMs: pages, diskSpill: false, planWarnings: [] };
      return { ok: true, value: { ...cost, workUnit: "pages_8kb" } };
    },
    evalOnSyntheticInstance: (_instance, sqls) => {
      const results = sqls.map((sql) => {
        const query = known(sql);
        return { ok: true as const, value: tableOf(query?.synthetic ?? query?.rows ?? []) };
      });
      return Promise.resolve({ ok: true, value: results });
    },
    close: () => Promise.resolve(),
  };
}

function task(id: string, efficiencyEligible: boolean): T.TaskSpec {
  return {
    id: brand(isTaskId, id),
    track: "warehouse",
    dbId: DB,
    dialect: "postgres",
    question: "Who placed the order?",
    evidence: null,
    goldSql: ["gold"],
    baselineSql: null,
    difficulty: "simple",
    featureTags: [],
    efficiencyEligible,
    profiles: ["smoke"],
    source: { repo: "fixture", path: "tasks", id },
  };
}

const TASKS = [task("scored", true), task("plain", false)];
const MANIFEST: T.TaskManifest = { digestSha256: "a".repeat(64), tasks: TASKS };
const NO_TAINT: readonly T.TaintReason[] = [];
const TAINT: readonly T.TaintReason[] = [{ kind: "unauthorized_model", detail: "request for x" }];

function trial(run: string, agent: string, sql: string | null, extra = {}): T.TrialRecord {
  const options = { taskId: "scored", taint: NO_TAINT, ...extra };
  return {
    runId: brand(isRunId, run),
    taskId: brand(isTaskId, options.taskId),
    agent,
    augmentation: "raw",
    statsProvenance: "wire_verified",
    startedAtIso: "2026-12-11T10:00:00Z",
    exit: { outcome: { kind: "exited", exitCode: 0 }, cliReportedUsage: null },
    ledger: {
      usageByModel: {},
      trajectory: [],
      ttfsMs: null,
      ttfqMs: 10,
      llmNetworkMs: 0,
      dbExecMs: 0,
      submission: sql === null ? { kind: "none" } : { kind: "sealed", sql },
      taintReasons: options.taint,
    },
    cost: { kind: "priced", usd: 0 },
  };
}

const root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-2a-grade-"));
const trialsByDir = new Map<string, readonly T.TrialRecord[]>();
afterAll(() => rm(root, { recursive: true, force: true }));

function snapshot(run: string, manifestSha256: string): RunConfigSnapshot {
  return {
    runId: brand(isRunId, run),
    startedAtIso: "2026-12-11T10:00:00Z",
    executionProfile: "smoke",
    accessMode: "live-db",
    augmentation: { profile: "raw", digestSha256: "0".repeat(64) },
    agents: [],
    manifestSha256: manifestSha256.repeat(64),
    pricingSha256: "1".repeat(64),
    sbxVersion: "not used",
    templateDigest: "not used",
    harnessVersions: {},
    dbSettings: {},
    anthropicCredential: "subscription",
  };
}

async function runDir(run: string, trials: readonly T.TrialRecord[], manifestSha256 = "a") {
  const dir = path.join(root, run);
  trialsByDir.set(dir, trials);
  const config = path.join(dir, RunFiles.RUN_FILES.config);
  await RunFiles.writeRunConfig(config, snapshot(run, manifestSha256));
  return dir;
}

async function grade(dir: string, compareRunDirs: readonly string[] = []) {
  const probe: Probe = { profiled: [], inFlight: 0, maxInFlight: 0, options: [] };
  let tickNs = 0n;
  const result = await gradeRun(dir, {
    adapter: fakeAdapter(probe),
    clock: { nowNs: () => (tickNs += 2_000_000n) },
    compareRunDirs,
    readManifest: () => Promise.resolve({ ok: true, value: MANIFEST }),
    readTrials: (file) => Promise.resolve(trialsByDir.get(path.dirname(file)) ?? []),
  });
  return { probe, result };
}

async function graded(dir: string, compareRunDirs: readonly string[] = []) {
  const { probe, result } = await grade(dir, compareRunDirs);
  if (!result.ok) throw new Error(`gradeRun refused: ${result.error.kind}`);
  const { kept, graded: timed } = result.value;
  return { probe, timed, grades: [...kept, ...timed.map(({ grade }) => grade)] };
}

function bufferScores(grades: readonly T.GradeRecord[]): Readonly<Record<string, number | string>> {
  const scores = grades.map(({ agent, efficiency }) => {
    const score = efficiency.kind === "profiled" ? efficiency.bufferScore : efficiency.kind;
    return [agent, typeof score === "number" ? Math.round(score * 10) / 10 : score] as const;
  });
  return Object.fromEntries(scores);
}

const A = trial("first", "a", "fast");
const FIRST = [
  A,
  trial("first", "b", "slow"),
  trial("first", "twin", "fast"),
  trial("first", "tainted", "fastest", { taint: TAINT }),
  trial("first", "lucky", "lucky"),
  trial("first", "unprofilable", "unprofilable"),
  trial("first", "plain", "fast", { taskId: "plain" }),
];

describe("gradeRun", () => {
  test("each funnel stage stops the submission that fails it", async () => {
    const sqls = [null, "gibberish", "broken", "endless", "wrong", "doubled", "cheat", "lucky"];
    const trials = [...sqls, "fast"].map((sql, i) => trial("funnel", `agent${i}`, sql));
    const { grades } = await graded(await runDir("funnel", trials));
    const verdicts = grades.map(({ correctness, detail }) => {
      const error = correctness.stage === "verified_ex" ? null : correctness.error;
      const mismatch = correctness.stage === "exec_valid" && detail !== null;
      return [correctness.stage, error, mismatch ? "says what differs" : detail];
    });
    expect(verdicts).toEqual([
      ["none", "no_submission", null],
      ["none", "parse_rejected", "syntax: near gibberish"],
      ["submitted", "exec_error", "division by zero"],
      ["submitted", "timeout", "ran past 30 s"],
      ["exec_valid", "value_mismatch", "says what differs"],
      ["exec_valid", "duplicate_rows", "says what differs"],
      ["strict_ex", "no_base_table", null],
      ["strict_ex", "coincidental_fp", null],
      ["verified_ex", null, null],
    ]);
    const refuted = grades[7]?.correctness;
    const witness = refuted !== undefined && "witness" in refuted ? refuted.witness : null;
    expect(witness?.candidate).toEqual({ ok: true, value: tableOf(["NaN"]) });
  });

  test("pool best is the lightest untainted verified work, and profiling runs one at a time", async () => {
    const dir = await runDir("first", FIRST);
    const { grades, probe, timed } = await graded(dir);
    expect(bufferScores(grades)).toEqual({
      a: 100,
      b: 50,
      twin: 100,
      tainted: 100,
      lucky: "unverified",
      unprofilable: "profile_failed",
      plain: "ineligible",
    });
    expect(probe.maxInFlight).toBe(1);
    expect(probe.profiled).toEqual(["gold", "fast", "slow", "fastest", "unprofilable"]);
    expect(new Set(probe.options.map((o) => `${o.warmupRuns}+${o.measuredRuns}`))).toEqual(
      new Set(["1+5"]),
    );
    const lucky = timed.find(({ grade }) => grade.agent === "lucky")?.timing;
    expect(lucky).toEqual({ funnelMs: 2, profileMs: 0 });
    expect(await readGradeRecords(path.join(dir, RunFiles.RUN_FILES.grades))).toEqual([...grades]);
  });

  test("a compared run adds its verified untainted work to the pool", async () => {
    await graded(await runDir("first", FIRST));
    const second = await runDir("second", [trial("second", "b", "slow")]);
    expect(bufferScores((await graded(second)).grades)).toEqual({ b: 100 });
    const compared = await graded(second, [path.join(root, "first")]);
    expect(bufferScores(compared.grades)).toEqual({ b: 50 });
  });

  test.each([
    ["manifest_mismatch", () => runDir("stale", [trial("stale", "a", "fast")], "b"), []],
    ["unknown_task", () => runDir("lost", [trial("lost", "a", "fast", { taskId: "gone" })]), []],
    ["duplicate_trial", () => runDir("twice", [A, A]), []],
    ["compare_run_ungraded", () => runDir("alone", []), ["ungraded"]],
    ["manifest_mismatch", () => runDir("alone", []), ["other-manifest"]],
  ] as const)("refuses a run with %s", async (kind, makeDir, compare) => {
    await runDir("ungraded", []);
    await runDir("other-manifest", [], "c");
    const dirs = compare.map((name) => path.join(root, name));
    const { result } = await grade(await makeDir(), dirs);
    expect(result.ok ? "graded" : result.error.kind).toBe(kind);
  });
});

describe("run files", () => {
  test("openRunDir starts a run with its snapshot and manifest, and resumes only that run", async () => {
    const tasksFile = path.join(root, "tasks.jsonl");
    await Bun.write(tasksFile, "task lines\n");
    const readTrials = (file: string) => Promise.resolve([{ ...A, agent: path.basename(file) }]);
    const opening = { runsDir: path.join(root, "runs"), tasksFile, readTrials };
    const fresh = snapshot("opened", "a");
    const started = await RunFiles.openRunDir({ ...opening, resumeDir: null, fresh });
    const dir = path.join(root, "runs", "opened");
    expect(started).toEqual({ ok: true, value: { dir, runId: fresh.runId, completed: [] } });
    expect(await Bun.file(path.join(dir, RunFiles.RUN_FILES.tasks)).text()).toBe("task lines\n");
    expect(await RunFiles.readRunConfig(path.join(dir, RunFiles.RUN_FILES.config))).toEqual(fresh);
    const later = {
      ...fresh,
      runId: brand(isRunId, "later"),
      startedAtIso: "2026-12-12T00:00:00Z",
    };
    const resumed = await RunFiles.openRunDir({ ...opening, resumeDir: dir, fresh: later });
    const kept = resumed.ok ? resumed.value.completed.map((key) => key.agent) : [];
    expect(resumed.ok ? `${resumed.value.runId} keeps ${kept.join()}` : resumed.error).toBe(
      "opened keeps trials.jsonl",
    );
    const manifest = { ...later, manifestSha256: "b".repeat(64) };
    for (const other of [manifest, { ...later, anthropicCredential: "api_key" as const }]) {
      const refused = await RunFiles.openRunDir({ ...opening, resumeDir: dir, fresh: other });
      expect(refused.ok ? "resumed" : refused.error).toContain("differ from the resumed run");
    }
  });

  test("readDbSettings returns the name and value pairs the dialect query yields", async () => {
    const probe: Probe = { profiled: [], inFlight: 0, maxInFlight: 0, options: [] };
    const text = (value: string): T.CanonicalValue => ({ kind: "text", value });
    const rows = [
      [text("jit"), text("off")],
      [text("work_mem"), text("65536")],
    ];
    const columns = ["name", "setting"].map((name) => ({ name, kind: "text" as const }));
    const answer = { table: { columns, rows }, truncated: false, execMs: 1 };
    const seen: string[] = [];
    const adapter: T.DialectAdapter = {
      ...fakeAdapter(probe),
      executeReadOnly: (dbId, sql) => {
        seen.push(`${dbId}: ${sql.split(" WHERE")[0]}`);
        return Promise.resolve({ ok: true, value: answer });
      },
    };
    expect(await RunFiles.readDbSettings(adapter, DB)).toEqual({ jit: "off", work_mem: "65536" });
    expect(seen).toEqual(["shop: SELECT name, setting FROM pg_settings"]);
  });
});

describe("verifyScorerAgainstCorpus", () => {
  const scored = (id: string, sqls: string, equivalent: boolean, seeded = false) => {
    const [referenceSql = "", candidateSql = ""] = sqls.split(" vs ");
    const pair = { catalog: CATALOG, seedDb: seeded ? DB : null, referenceSql, candidateSql };
    return {
      dataset: seeded ? "seeded" : "synthetic",
      id,
      equivalent,
      ...pair,
    } satisfies ScorerCase;
  };

  test("counts unsound refutations, misses and skips per dataset", async () => {
    const probe: Probe = { profiled: [], inFlight: 0, maxInFlight: 0, options: [] };
    const cases = [
      scored("same-kept", "gold vs fast", true),
      scored("same-refuted", "gold vs lucky", true),
      scored("different-refuted", "gold vs lucky", false),
      scored("different-missed", "gold vs slow", false),
      scored("unparsed", "gold vs gibberish", false),
      scored("no-tables", "cheat vs cheat", true),
      scored("seed-differs", "gold vs wrong", false, true),
      scored("seed-fails", "gold vs broken", true, true),
      scored("seed-agrees", "gold vs fast", true, true),
      scored("seed-only", "cheat vs cheat", true, true),
    ];
    expect(await verifyScorerAgainstCorpus(cases, fakeAdapter(probe))).toEqual([
      {
        dataset: "synthetic",
        refutedEquivalent: ["same-refuted"],
        keptEquivalent: 1,
        refutedDifferent: 1,
        keptDifferent: 1,
        skipped: 2,
        precision: 0.5,
        recall: 0.5,
      },
      {
        dataset: "seeded",
        refutedEquivalent: [],
        keptEquivalent: 2,
        refutedDifferent: 1,
        keptDifferent: 0,
        skipped: 1,
        precision: 1,
        recall: 1,
      },
    ]);
  });
});
