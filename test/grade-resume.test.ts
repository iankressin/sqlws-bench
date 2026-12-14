import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeTaskManifest } from "../src/corpus/manifest.ts";
import { gradeRun } from "../src/grader/pipeline.ts";
import * as RunFiles from "../src/grader/run-files.ts";
import type { CanonicalTable } from "../src/types/canonical.ts";
import { isDbId, isRunId, isTaskId } from "../src/types/ids.ts";
import type { TableSchema } from "../src/types/schema.ts";
import type { DialectAdapter } from "../src/types/dialect.ts";
import type { TaskSpec } from "../src/types/task.ts";
import type { GradeRecord } from "../src/types/grade.ts";
import type { TrialRecord } from "../src/types/trial.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const DB = brand(isDbId, "shop");
const RUN = brand(isRunId, "resume");
const COLUMN = { name: "name", sqlType: "text", kind: "text", notNull: true } as const;
const TABLE: TableSchema = {
  schema: "public",
  name: "t",
  comment: null,
  columns: [{ ...COLUMN, comment: null, enumValues: null }],
  primaryKey: [],
  foreignKeys: [],
  ruleSql: [],
};
const ALICE: CanonicalTable = {
  columns: [{ name: "name", kind: "text" }],
  rows: [[{ kind: "text", value: "Alice" }]],
};

// Every query returns the same row everywhere, except that SQL named in faults throws the way the
// driver throws when PostgreSQL fails outside the query. Each query logs how many grades are on disk.
function fakeAdapter(faults: ReadonlySet<string>, executed: string[]): DialectAdapter {
  const unused = (): Promise<never> => Promise.reject(new Error("the grader must not call this"));
  const ast = {
    tables: ["t"],
    orderByKeys: [],
    hasLimit: false,
    literals: [],
    features: [],
    environmentReads: [],
  };
  return {
    dialect: "postgres",
    parseAndValidateSelect: () => Promise.resolve({ ok: true, value: ast }),
    introspectSchema: () => Promise.resolve({ dbId: DB, ddl: "", tables: [TABLE] }),
    executeReadOnly: async (_dbId, sql) => {
      executed.push(`${sql}:${(await gradesOnDisk()).length}`);
      if (faults.has(sql)) throw new Error("PostgreSQL failed outside the query");
      return { ok: true, value: { table: ALICE, truncated: false, execMs: 1 } };
    },
    explainOnly: unused,
    profileEfficiency: unused,
    evalOnSyntheticInstance: (_dbId, _instance, sqls) =>
      Promise.resolve({ ok: true, value: sqls.map(() => ({ ok: true as const, value: ALICE })) }),
    close: () => Promise.resolve(),
  };
}

function task(id: string, gold: string): TaskSpec {
  return {
    id: brand(isTaskId, id),
    track: "functional",
    dbId: DB,
    dialect: "postgres",
    question: "Who placed the order?",
    evidence: null,
    goldSql: [gold],
    baselineSql: null,
    difficulty: "simple",
    featureTags: [],
    efficiencyEligible: false,
    profiles: ["smoke"],
    source: { repo: "fixture", path: "tasks", id },
  };
}

function trial(agent: string, taskId: string, sql: string): TrialRecord {
  return {
    runId: RUN,
    taskId: brand(isTaskId, taskId),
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
      submission: { kind: "sealed", sql },
      taintReasons: [],
    },
    cost: { kind: "priced", usd: 0 },
  };
}

const TASKS = [task("t1", "gold"), task("t2", "gold2"), task("t3", "gold3")];
const TRIALS = [
  trial("a", "t1", "good"),
  trial("b", "t1", "fault"),
  trial("c", "t2", "other"),
  trial("d", "t3", "more"),
];
const root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-3d-resume-"));
afterAll(() => rm(root, { recursive: true, force: true }));

async function gradesOnDisk(): Promise<readonly GradeRecord[]> {
  const read = await RunFiles.readRunFile(root, "grades");
  return read.ok ? read.value : [];
}

async function grade(faults: readonly string[]) {
  const executed: string[] = [];
  const result = await gradeRun(root, {
    adapter: fakeAdapter(new Set(faults), executed),
    clock: { nowNs: () => 0n },
    compareRunDirs: [],
  });
  const graded = (await gradesOnDisk()).map(({ agent, taskId }) => `${agent}@${taskId}`);
  return { refusal: result.ok ? null : result.error.message, executed, graded };
}

test("a throw costs one trial its grade, and grading again retries only unfinished tasks", async () => {
  const manifest = await writeTaskManifest(path.join(root, RunFiles.RUN_FILES.tasks), TASKS);
  const trialLines = TRIALS.map((trial) => `${JSON.stringify(trial)}\n`).join("");
  await Bun.write(path.join(root, RunFiles.RUN_FILES.trials), trialLines);
  await RunFiles.writeRunConfig(path.join(root, RunFiles.RUN_FILES.config), {
    runId: RUN,
    startedAtIso: "2026-12-11T10:00:00Z",
    executionProfile: "smoke",
    accessMode: "live-db",
    augmentation: { profile: "raw", digestSha256: "0".repeat(64) },
    agents: [],
    manifestSha256: manifest.digestSha256,
    pricingSha256: "1".repeat(64),
    sbxVersion: "not used",
    templateDigest: "not used",
    harnessVersions: {},
    dbSettings: {},
    anthropicCredential: null,
  });
  const failed = "PostgreSQL failed outside the query";
  expect(await grade(["fault", "gold2"])).toEqual({
    refusal: `2 trials have no grade; grade the run again to retry them: b@raw on t1: ${failed}; c@raw on t2: ${failed}`,
    executed: ["gold:0", "good:0", "fault:0", "gold2:1", "gold3:1", "more:1"],
    graded: ["a@t1", "d@t3"],
  });
  expect(await grade([])).toEqual({
    refusal: null,
    executed: ["gold:1", "good:1", "fault:1", "gold2:3", "other:3"],
    graded: ["d@t3", "a@t1", "b@t1", "c@t2"],
  });
  // A complete file is a finished grade, so grading again starts over.
  expect(await grade([])).toEqual({
    refusal: null,
    executed: ["gold:0", "good:0", "fault:0", "gold2:2", "other:2", "gold3:3", "more:3"],
    graded: ["a@t1", "b@t1", "c@t2", "d@t3"],
  });
});
