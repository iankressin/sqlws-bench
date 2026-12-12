import path from "node:path";
import type * as T from "../types.ts";
import { type ExecutedSubmission, type FunnelVerdict, gradeCorrectness } from "./anti-cheat.ts";
import { compareTables } from "./compare.ts";
import { findCounterexample } from "./counterexample.ts";
import { gradeTaskEfficiency } from "./efficiency.ts";
import { appendGradeRecords, readGradeRecords, writeGradeRecords } from "./grade-records.ts";
import { RUN_FILES } from "./run-files.ts";
import {
  isTainted,
  keyOf,
  loadRun,
  type GradeConfig,
  type GradeRunError,
  type TaskGroup,
} from "./run-loader.ts";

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

// failures holds one line for each trial that threw while it was graded and so has no grade.
interface TaskGrades {
  readonly graded: readonly { readonly grade: T.GradeRecord; readonly timing: TrialTiming }[];
  readonly failures: readonly string[];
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

function elapsedMs(clock: T.Clock, startNs: bigint): number {
  return Number(clock.nowNs() - startNs) / NS_PER_MS;
}

function failureOf(trial: T.TrialRecord, error: unknown): string {
  const label = `${trial.agent}@${trial.augmentation} on ${trial.taskId}`;
  if (!(error instanceof Error)) return `${label}: ${String(error)}`;
  return `${label}: ${error.message}${error.cause instanceof Error ? `: ${error.cause.message}` : ""}`;
}

function settled(verdict: FunnelVerdict): Settled {
  if (verdict.kind === "graded") return verdict;
  throw new Error("the correctness funnel left a submission ungraded");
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
): Promise<TaskGrades> {
  const reference = await loadReference(ctx, task);
  const judged: Judged[] = [];
  const failures: string[] = [];
  for (const trial of trials) {
    const startNs = ctx.clock.nowNs();
    try {
      const verdict = await runFunnel(ctx.adapter, task, reference, trial.ledger.submission);
      judged.push({ trial, verdict, funnelMs: elapsedMs(ctx.clock, startNs) });
    } catch (error) {
      failures.push(failureOf(trial, error));
    }
  }
  const measured = await gradeEfficiency(ctx, task, judged, compareWorks);
  const graded = measured.map(({ trial, verdict, funnelMs, efficiency, profileMs }) => {
    const { runId, taskId, agent, augmentation } = trial;
    const { track, difficulty, featureTags } = task;
    const { correctness, detail } = verdict;
    const key = { runId, taskId, agent, augmentation };
    const grade = { ...key, track, difficulty, featureTags, correctness, detail, efficiency };
    return { grade, timing: { taskId, agent, funnelMs, profileMs } };
  });
  return { graded, failures };
}

// A task counts as graded once all its trials are, since efficiency scores a trial against the
// others on its task. A complete file means a fresh regrade, a partial one a resumed grade.
function resumableGrades(
  groups: readonly TaskGroup[],
  existing: readonly T.GradeRecord[],
): T.GradeRecord[] {
  const byKey = new Map(existing.map((grade) => [keyOf(grade), grade]));
  const finished = groups.flatMap(({ trials }) => {
    const grades = trials.map((trial) => byKey.get(keyOf(trial)));
    return grades.every((grade): grade is T.GradeRecord => grade !== undefined) ? [grades] : [];
  });
  return finished.length === groups.length ? [] : finished.flat();
}

// Each task's grades are appended as soon as it finishes, so a trial that throws costs only its own
// grade, and grading the run again retries just the tasks that are missing grades.
export async function gradeRun(
  runDir: string,
  config: GradeConfig,
): Promise<T.Result<GradeRunReport, GradeRunError>> {
  const loaded = await loadRun(runDir, config);
  if (!loaded.ok) return loaded;
  const { groups, compareWorks } = loaded.value;
  const file = path.join(runDir, RUN_FILES.grades);
  const kept = resumableGrades(groups, (await readGradeRecords(file)) ?? []);
  await writeGradeRecords(file, kept);
  const finished = new Set(kept.map((grade) => grade.taskId));
  const ctx: GradeContext = { adapter: config.adapter, clock: config.clock, catalogs: new Map() };
  const grades = [...kept];
  const timings: TrialTiming[] = [];
  const failures: string[] = [];
  for (const group of groups.filter(({ task }) => !finished.has(task.id))) {
    const done = await gradeTask(ctx, group, compareWorks.get(group.task.id) ?? []).catch(
      (error: unknown): TaskGrades => ({
        graded: [],
        failures: group.trials.map((trial) => failureOf(trial, error)),
      }),
    );
    const added = done.graded.map(({ grade }) => grade);
    await appendGradeRecords(file, added);
    grades.push(...added);
    timings.push(...done.graded.map(({ timing }) => timing));
    failures.push(...done.failures);
  }
  if (failures.length === 0) return { ok: true, value: { grades, timings } };
  const retry = `${failures.length} trials have no grade; grade the run again to retry them`;
  return {
    ok: false,
    error: { kind: "trials_ungraded", message: `${retry}: ${failures.join("; ")}` },
  };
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
