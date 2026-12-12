import path from "node:path";
import type * as T from "../types.ts";
import { type ExecutedSubmission, type FunnelVerdict, gradeCorrectness } from "./anti-cheat.ts";
import { compareTables } from "./compare.ts";
import { findCounterexample } from "./counterexample.ts";
import { gradeTaskEfficiency } from "./efficiency.ts";
import { readGradeRecords, writeGradeRecords } from "./grade-records.ts";
import { readRunConfig, RUN_FILES } from "./run-files.ts";

const NS_PER_MS = 1_000_000;
const SUBMISSION_EXEC_TIMEOUT_MS = 30_000;
const GOLD_EXEC_TIMEOUT_MS = 5 * 60_000;
const MAX_RESULT_ROWS = 100_000;
const MAX_RESULT_BYTES = 64 * 1024 * 1024;
const WARMUP_EXPLAIN_RUNS = 1;
const MEASURED_EXPLAIN_RUNS = 5;
const SUBMISSION_PROFILE_TIMEOUT_MS = 3 * 60_000;
const REFERENCE_PROFILE_TIMEOUT_MS = 30 * 60_000;

const RESULT_CAPS = { maxRows: MAX_RESULT_ROWS, maxBytes: MAX_RESULT_BYTES };
const SUBMISSION_CAPS: T.ExecCaps = { ...RESULT_CAPS, timeoutMs: SUBMISSION_EXEC_TIMEOUT_MS };
const GOLD_CAPS: T.ExecCaps = { ...RESULT_CAPS, timeoutMs: GOLD_EXEC_TIMEOUT_MS };
const EXPLAIN_RUNS = { warmupRuns: WARMUP_EXPLAIN_RUNS, measuredRuns: MEASURED_EXPLAIN_RUNS };
const OVER_CAPS: T.DbError = {
  kind: "runtime",
  message: `the result exceeds ${MAX_RESULT_ROWS} rows or ${MAX_RESULT_BYTES} bytes`,
};

type Profile = T.Result<T.WorkMetrics, T.DbError>;
type Settled = Extract<FunnelVerdict, { readonly kind: "graded" }>;

// Trials and the manifest belong to layers the grader may not import, so their readers come in.
interface GradeConfig {
  readonly adapter: T.DialectAdapter;
  readonly clock: T.Clock;
  readonly compareRunDirs: readonly string[];
  readonly readManifest: (file: string) => Promise<T.Result<T.TaskManifest, string>>;
  readonly readTrials: (file: string) => Promise<readonly T.TrialRecord[]>;
}

interface GradeRunError {
  readonly kind:
    | "manifest_unreadable"
    | "manifest_mismatch"
    | "unknown_task"
    | "duplicate_trial"
    | "compare_run_ungraded";
  readonly message: string;
}

// funnelMs covers parsing, execution, comparison, the audit and the counterexample search.
// profileMs is 0 for a trial that was not profiled and near 0 when its SQL was already measured.
interface TrialTiming {
  readonly taskId: T.TaskId;
  readonly agent: string;
  readonly funnelMs: number;
  readonly profileMs: number;
}

interface GradeRunReport {
  readonly grades: readonly T.GradeRecord[];
  readonly timings: readonly TrialTiming[];
}

interface GoldRun {
  readonly sql: string;
  readonly ast: T.SqlAstInfo;
  readonly table: T.CanonicalTable;
}

interface Reference {
  readonly catalog: T.SchemaCatalog;
  readonly golds: readonly [GoldRun, ...GoldRun[]];
}

interface TaskGroup {
  readonly task: T.TaskSpec;
  readonly trials: T.TrialRecord[];
}

interface LoadedRun {
  readonly groups: readonly TaskGroup[];
  readonly compareWorks: ReadonlyMap<T.TaskId, readonly T.WorkMetrics[]>;
}

interface Judged {
  readonly trial: T.TrialRecord;
  readonly verdict: Settled;
  readonly funnelMs: number;
}

interface Measured extends Judged {
  readonly efficiency: T.EfficiencyGrade;
  readonly profileMs: number;
}

interface GradeContext {
  readonly adapter: T.DialectAdapter;
  readonly clock: T.Clock;
  readonly catalogs: Map<T.DbId, T.SchemaCatalog>;
}

const keyOf = (key: T.TrialKey): string =>
  JSON.stringify([key.runId, key.taskId, key.agent, key.augmentation]);
const isTainted = (trial: T.TrialRecord): boolean => trial.ledger.taintReasons.length > 0;
const refuse = (kind: GradeRunError["kind"], message: string): T.Result<never, GradeRunError> => ({
  ok: false,
  error: { kind, message },
});

function elapsedMs(clock: T.Clock, startNs: bigint): number {
  return Number(clock.nowNs() - startNs) / NS_PER_MS;
}

function settled(verdict: FunnelVerdict): Settled {
  if (verdict.kind === "graded") return verdict;
  throw new Error("the correctness funnel left a submission ungraded");
}

// A compared run adds the work of its verified, untainted submissions to each task's pool.
async function readCompareWorks(
  config: GradeConfig,
  manifestSha256: string,
): Promise<T.Result<LoadedRun["compareWorks"], GradeRunError>> {
  const works = new Map<T.TaskId, T.WorkMetrics[]>();
  for (const dir of config.compareRunDirs) {
    const other = await readRunConfig(path.join(dir, RUN_FILES.config));
    if (other.manifestSha256 !== manifestSha256) {
      return refuse("manifest_mismatch", `${dir} ran a different task manifest than this run`);
    }
    const grades = await readGradeRecords(path.join(dir, RUN_FILES.grades));
    if (grades === null) return refuse("compare_run_ungraded", `${dir} has no grades; grade it`);
    const trials = await config.readTrials(path.join(dir, RUN_FILES.trials));
    const tainted = new Set(trials.filter(isTainted).map(keyOf));
    for (const grade of grades) {
      if (grade.efficiency.kind !== "profiled" || tainted.has(keyOf(grade))) continue;
      works.set(grade.taskId, [...(works.get(grade.taskId) ?? []), grade.efficiency.work]);
    }
  }
  return { ok: true, value: works };
}

async function loadRun(
  runDir: string,
  config: GradeConfig,
): Promise<T.Result<LoadedRun, GradeRunError>> {
  const snapshot = await readRunConfig(path.join(runDir, RUN_FILES.config));
  const tasksFile = path.join(runDir, RUN_FILES.tasks);
  const manifest = await config.readManifest(tasksFile);
  if (!manifest.ok) return refuse("manifest_unreadable", manifest.error);
  const { digestSha256, tasks } = manifest.value;
  if (digestSha256 !== snapshot.manifestSha256) {
    const recorded = `the run recorded ${snapshot.manifestSha256}`;
    return refuse("manifest_mismatch", `${tasksFile} hashes to ${digestSha256}, but ${recorded}`);
  }
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const groups = new Map<T.TaskId, TaskGroup>();
  const seen = new Set<string>();
  for (const trial of await config.readTrials(path.join(runDir, RUN_FILES.trials))) {
    const task = taskById.get(trial.taskId);
    const label = `trial ${trial.agent}@${trial.augmentation} on ${trial.taskId}`;
    if (task === undefined) return refuse("unknown_task", `${label} is not in ${tasksFile}`);
    if (seen.has(keyOf(trial))) return refuse("duplicate_trial", `${label} is recorded twice`);
    seen.add(keyOf(trial));
    const group = groups.get(task.id) ?? { task, trials: [] };
    group.trials.push(trial);
    groups.set(task.id, group);
  }
  const compareWorks = await readCompareWorks(config, digestSha256);
  if (!compareWorks.ok) return compareWorks;
  return { ok: true, value: { groups: [...groups.values()], compareWorks: compareWorks.value } };
}

// prepare admitted every gold query, so one that fails here is a fault, not a grade.
async function loadReference(ctx: GradeContext, task: T.TaskSpec): Promise<Reference> {
  const catalog = ctx.catalogs.get(task.dbId) ?? (await ctx.adapter.introspectSchema(task.dbId));
  ctx.catalogs.set(task.dbId, catalog);
  const runGold = async (sql: string): Promise<GoldRun> => {
    const parsed = await ctx.adapter.parseAndValidateSelect(sql);
    if (!parsed.ok) throw new Error(`task ${task.id}: gold SQL rejected: ${parsed.error.message}`);
    const ran = await ctx.adapter.executeReadOnly(task.dbId, sql, GOLD_CAPS);
    const failure = ran.ok ? null : ran.error;
    if (!ran.ok || ran.value.truncated) {
      throw new Error(`task ${task.id}: gold SQL failed: ${(failure ?? OVER_CAPS).message}`);
    }
    return { sql, ast: parsed.value, table: ran.value.table };
  };
  const [first, ...rest] = task.goldSql;
  const golds: [GoldRun, ...GoldRun[]] = [await runGold(first)];
  for (const sql of rest) golds.push(await runGold(sql));
  return { catalog, golds };
}

async function runFunnel(
  adapter: T.DialectAdapter,
  task: T.TaskSpec,
  reference: Reference,
  submitted: T.Submission,
): Promise<Settled> {
  if (submitted.kind === "none") return settled(gradeCorrectness({ reached: "no_submission" }));
  const { sql } = submitted;
  const parsed = await adapter.parseAndValidateSelect(sql);
  if (!parsed.ok) {
    const verdict = settled(gradeCorrectness({ reached: "parse_rejected" }));
    return { ...verdict, detail: `${parsed.error.reason}: ${parsed.error.message}` };
  }
  const ran = await adapter.executeReadOnly(task.dbId, sql, SUBMISSION_CAPS);
  if (!ran.ok) return settled(gradeCorrectness({ reached: "exec_failed", error: ran.error }));
  if (ran.value.truncated) {
    return settled(gradeCorrectness({ reached: "exec_failed", error: OVER_CAPS }));
  }
  const { catalog, golds } = reference;
  const ast = parsed.value;
  const submission: ExecutedSubmission = { sql, ast, table: ran.value.table, golds, task, catalog };
  const first = gradeCorrectness({ reached: "executed", submission });
  if (first.kind === "graded") return first;
  const outcome = await findCounterexample(adapter, { catalog, golds, candidate: { sql, ast } });
  return settled(gradeCorrectness({ reached: "counterexample_checked", submission, outcome }));
}

function verifiedSql({ trial, verdict }: Judged): string | null {
  const { submission } = trial.ledger;
  const verified = verdict.correctness.stage === "verified_ex" && submission.kind !== "none";
  return verified ? submission.sql : null;
}

// Each call awaits the one before it, so the database never profiles two queries at once.
// Equal SQL text is measured once per task, which keeps two identical answers at one score.
function serialProfiler(ctx: GradeContext, task: T.TaskSpec) {
  const measured = new Map<string, Profile>();
  return async (sql: string, timeoutMs: number): Promise<Profile> => {
    const known = measured.get(sql);
    if (known !== undefined) return known;
    const options = { ...EXPLAIN_RUNS, timeoutMs };
    const profile = await ctx.adapter.profileEfficiency(task.dbId, sql, options);
    measured.set(sql, profile);
    return profile;
  };
}

async function gradeEfficiency(
  ctx: GradeContext,
  task: T.TaskSpec,
  judged: readonly Judged[],
  compareWorks: readonly T.WorkMetrics[],
): Promise<readonly Measured[]> {
  const unmeasured = (kind: "ineligible" | "unverified"): Measured[] =>
    judged.map((entry) => ({ ...entry, efficiency: { kind }, profileMs: 0 }));
  if (!task.efficiencyEligible) return unmeasured("ineligible");
  if (judged.every((entry) => verifiedSql(entry) === null)) return unmeasured("unverified");
  const profile = serialProfiler(ctx, task);
  const reference = async (sql: string): Promise<T.WorkMetrics> => {
    const work = await profile(sql, REFERENCE_PROFILE_TIMEOUT_MS);
    if (work.ok) return work.value;
    throw new Error(`task ${task.id}: reference profile failed: ${work.error.message}`);
  };
  const [firstGold, ...otherGolds] = task.goldSql;
  const referenceWorks: [T.WorkMetrics, ...T.WorkMetrics[]] = [await reference(firstGold)];
  for (const sql of otherGolds) referenceWorks.push(await reference(sql));
  const baselineWork = task.baselineSql === null ? null : await reference(task.baselineSql);
  const entries: (Judged & { profile: Profile | null; profileMs: number })[] = [];
  for (const entry of judged) {
    const sql = verifiedSql(entry);
    const startNs = ctx.clock.nowNs();
    const own = sql === null ? null : await profile(sql, SUBMISSION_PROFILE_TIMEOUT_MS);
    const profileMs = own === null ? 0 : elapsedMs(ctx.clock, startNs);
    entries.push({ ...entry, profile: own, profileMs });
  }
  // A tainted trial is scored against the pool but never joins it, so it cannot move another score.
  const pool = entries.filter((entry) => !isTainted(entry.trial));
  const compared = compareWorks.map((value): Profile => ({ ok: true, value }));
  return entries.map((entry) => {
    const others = pool.filter((member) => member !== entry).map((member) => member.profile);
    const trials = [entry.profile, ...others, ...compared];
    const [efficiency] = gradeTaskEfficiency({ referenceWorks, baselineWork, trials });
    if (efficiency === undefined) throw new Error(`task ${task.id}: no efficiency grade returned`);
    return { ...entry, efficiency };
  });
}

async function gradeTask(
  ctx: GradeContext,
  { task, trials }: TaskGroup,
  compareWorks: readonly T.WorkMetrics[],
): Promise<readonly { grade: T.GradeRecord; timing: TrialTiming }[]> {
  const reference = await loadReference(ctx, task);
  const judged: Judged[] = [];
  for (const trial of trials) {
    const startNs = ctx.clock.nowNs();
    const verdict = await runFunnel(ctx.adapter, task, reference, trial.ledger.submission);
    judged.push({ trial, verdict, funnelMs: elapsedMs(ctx.clock, startNs) });
  }
  const measured = await gradeEfficiency(ctx, task, judged, compareWorks);
  return measured.map(({ trial, verdict, funnelMs, efficiency, profileMs }) => {
    const { runId, taskId, agent, augmentation } = trial;
    const { track, difficulty, featureTags } = task;
    const { correctness, detail } = verdict;
    const key = { runId, taskId, agent, augmentation };
    const grade = { ...key, track, difficulty, featureTags, correctness, detail, efficiency };
    return { grade, timing: { taskId, agent, funnelMs, profileMs } };
  });
}

// Grades are written task by task in the order tasks first appear in trials.jsonl.
export async function gradeRun(
  runDir: string,
  config: GradeConfig,
): Promise<T.Result<GradeRunReport, GradeRunError>> {
  const loaded = await loadRun(runDir, config);
  if (!loaded.ok) return loaded;
  const ctx: GradeContext = { adapter: config.adapter, clock: config.clock, catalogs: new Map() };
  const grades: T.GradeRecord[] = [];
  const timings: TrialTiming[] = [];
  for (const group of loaded.value.groups) {
    const compareWorks = loaded.value.compareWorks.get(group.task.id) ?? [];
    for (const { grade, timing } of await gradeTask(ctx, group, compareWorks)) {
      grades.push(grade);
      timings.push(timing);
    }
  }
  await writeGradeRecords(path.join(runDir, RUN_FILES.grades), grades);
  return { ok: true, value: { grades, timings } };
}

// seedDb names a loaded database on which both queries can also run, as FLEX pairs need.
export interface ScorerCase {
  readonly dataset: string;
  readonly id: string;
  readonly catalog: T.SchemaCatalog;
  readonly seedDb: T.DbId | null;
  readonly referenceSql: string;
  readonly candidateSql: string;
  readonly equivalent: boolean;
}

type CaseVerdict = "different" | "same" | "skipped";

// A query in another dialect may fail to run here, which says nothing about the scorer.
async function compareOnSeed(
  adapter: T.DialectAdapter,
  seedDb: T.DbId,
  scored: ScorerCase,
  orderByKeys: readonly T.OrderByKey[],
): Promise<CaseVerdict> {
  const gold = await adapter.executeReadOnly(seedDb, scored.referenceSql, GOLD_CAPS);
  const pred = await adapter.executeReadOnly(seedDb, scored.candidateSql, GOLD_CAPS);
  if (!gold.ok || !pred.ok || gold.value.truncated || pred.value.truncated) return "skipped";
  const compared = compareTables(gold.value.table, pred.value.table, { orderByKeys });
  return compared.strictEx ? "same" : "different";
}

async function judgeCase(adapter: T.DialectAdapter, scored: ScorerCase): Promise<CaseVerdict> {
  const { catalog, seedDb, referenceSql, candidateSql } = scored;
  const reference = await adapter.parseAndValidateSelect(referenceSql);
  const candidate = await adapter.parseAndValidateSelect(candidateSql);
  if (!reference.ok || !candidate.ok) return "skipped";
  if (seedDb !== null) {
    const seeded = await compareOnSeed(adapter, seedDb, scored, reference.value.orderByKeys);
    if (seeded !== "same") return seeded;
  }
  const outcome = await findCounterexample(adapter, {
    catalog,
    golds: [{ sql: referenceSql, ast: reference.value }],
    candidate: { sql: candidateSql, ast: candidate.value },
  });
  switch (outcome.kind) {
    case "refuted":
      return "different";
    case "survived":
      return "same";
    case "not_applicable":
      return seedDb === null ? "skipped" : "same";
  }
}

function rate(hits: number, misses: number): number | null {
  return hits + misses === 0 ? null : hits / (hits + misses);
}

// refutedEquivalent lists the unsound refutations: pairs labelled equivalent that the scorer told
// apart. precision and recall rate the scorer at telling apart the pairs labelled different.
export async function verifyScorerAgainstCorpus(
  cases: readonly ScorerCase[],
  adapter: T.DialectAdapter,
) {
  const judged: { readonly scored: ScorerCase; readonly verdict: CaseVerdict }[] = [];
  for (const scored of cases) judged.push({ scored, verdict: await judgeCase(adapter, scored) });
  return [...new Set(cases.map((scored) => scored.dataset))].map((dataset) => {
    const own = judged.filter(({ scored }) => scored.dataset === dataset);
    const pick = (equivalent: boolean, verdict: CaseVerdict): string[] =>
      own
        .filter((row) => row.scored.equivalent === equivalent && row.verdict === verdict)
        .map((row) => row.scored.id);
    const refutedEquivalent = pick(true, "different");
    const refutedDifferent = pick(false, "different").length;
    const keptDifferent = pick(false, "same").length;
    return {
      dataset,
      refutedEquivalent,
      keptEquivalent: pick(true, "same").length,
      refutedDifferent,
      keptDifferent,
      skipped: own.filter((row) => row.verdict === "skipped").length,
      precision: rate(refutedDifferent, refutedEquivalent.length),
      recall: rate(refutedDifferent, keptDifferent),
    };
  });
}
