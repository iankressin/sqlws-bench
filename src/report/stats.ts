import type * as T from "../types.ts";
import type { HarnessSpec } from "../types/harness.ts";
import type { RunConfigSnapshot } from "../types/run.ts";
import { isTainted, trialKeyText, type TrialKey, type TrialRecord } from "../types/trial.ts";
import { charged, TAINTED } from "./taint.ts";
import type { Correctness, EfficiencyGrade, GradeRecord } from "../types/grade.ts";

const RAW_AUGMENTATION = "raw";
const MIN_LOGICAL_WORK = 1;
const MEDIAN_PERCENT = 50;
const P90_PERCENT = 90;
const PERCENT_SCALE = 100;

type NonEmpty<Item> = readonly [Item, ...Item[]];
type Profiled = Extract<EfficiencyGrade, { readonly kind: "profiled" }>;

export interface GradedTrial {
  readonly trial: TrialRecord;
  readonly grade: GradeRecord;
}

export type CohortCost =
  | {
      readonly kind: "priced";
      readonly totalCostUsd: number;
      readonly meanCostUsd: number;
      readonly costPerVerifiedQueryUsd: number | null;
    }
  | {
      readonly kind: "unpriced";
      readonly unpricedTrials: number;
      readonly models: readonly string[];
    };

// Rates are fractions of trialCount. Efficiency rollups cover efficiency-eligible trials only and
// are null when the cohort has none.
export interface Summary {
  readonly trialCount: number;
  readonly unverifiedTrials: number;
  readonly verifiedExRate: number;
  readonly strictExRate: number;
  readonly relaxedExRate: number;
  readonly coincidentalFpRate: number;
  readonly execValidRate: number;
  readonly bufferEfficiencyScore: number | null;
  readonly timeEfficiencyScore: number | null;
  readonly mostEfficientRate: number | null;
  readonly beatsGoldRate: number | null;
  readonly track4GeomeanSpeedup: number | null;
  readonly p50TtfqMs: number;
  readonly p90TtfqMs: number;
  readonly p50TtfsMs: number | null;
  readonly meanLlmNetworkMs: number;
  readonly meanDbExecMs: number;
  readonly cost: CohortCost;
}

export interface Entry {
  readonly label: string;
  readonly agent: string;
  readonly augmentation: string;
  readonly cohort: NonEmpty<GradedTrial>;
  readonly summary: Summary;
}

export interface DeltaRow {
  readonly group: string;
  readonly baseline: string;
  readonly compared: string;
  readonly sharedTasks: number;
  readonly baselineSummary: Summary;
  readonly comparedSummary: Summary;
}

export interface Grid<Cell> {
  readonly columns: readonly string[];
  readonly rows: readonly { readonly label: string; readonly cells: readonly Cell[] }[];
}

type Breakdown = Grid<Summary | null>;
export type WorkRatio = { readonly geomean: number; readonly sharedTasks: number };

export interface ReportStats {
  readonly configs: NonEmpty<RunConfigSnapshot>;
  readonly runIds: readonly T.RunId[];
  readonly leaderboard: readonly Entry[];
  readonly unverified: readonly Entry[];
  readonly augmentationDeltas: readonly DeltaRow[];
  readonly harnessDeltas: readonly DeltaRow[];
  readonly breakdowns: Readonly<
    Record<"track" | "difficulty" | "featureTag" | "errorCategory", Breakdown>
  >;
  readonly workRatios: Grid<WorkRatio | null>;
  // A tainted trial broke a gateway rule. Every aggregate above counts it as a failed trial.
  readonly tainted: readonly GradedTrial[];
  readonly trials: readonly GradedTrial[];
}

export interface ReportInputError {
  readonly kind: "duplicate_trial" | "duplicate_grade" | "ungraded_trial" | "orphan_grade";
  readonly key: TrialKey;
}

type Stage = Correctness["stage"];
type Ranks<Key extends string> = Readonly<Record<Key, number>>;
const FUNNEL: Ranks<Stage> = { none: 0, submitted: 1, exec_valid: 2, strict_ex: 3, verified_ex: 4 };
const TRACK_ORDER: Ranks<T.TrackId> = { functional: 1, dirty_schema: 2, warehouse: 3, optimize: 4 };
const DIFFICULTY_ORDER: Ranks<T.Difficulty> = { simple: 1, moderate: 2, hard: 3 };

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function nonEmpty<Item>(items: readonly Item[]): NonEmpty<Item> | null {
  const [head, ...rest] = items;
  return head === undefined ? null : [head, ...rest];
}

function mapNonEmpty<Item, Out>(items: NonEmpty<Item>, map: (item: Item) => Out): NonEmpty<Out> {
  const [head, ...rest] = items;
  return [map(head), ...rest.map(map)];
}

function groupBy<Item>(
  items: readonly Item[],
  keysOf: (item: Item) => readonly string[],
): Map<string, [Item, ...Item[]]> {
  const groups = new Map<string, [Item, ...Item[]]>();
  for (const item of items) {
    for (const key of keysOf(item)) {
      const group = groups.get(key);
      if (group === undefined) groups.set(key, [item]);
      else group.push(item);
    }
  }
  return groups;
}

function mean(values: NonEmpty<number>): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function geomean(values: NonEmpty<number>): number {
  return Math.exp(mean(mapNonEmpty(values, Math.log)));
}

// Nearest rank: the smallest observed value with at least `percent` of the sample at or below it.
function percentile(values: NonEmpty<number>, percent: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percent * sorted.length) / PERCENT_SCALE));
  return sorted[rank - 1] ?? values[0];
}

export function entryLabel(key: TrialKey): string {
  return `${key.agent}@${key.augmentation}`;
}

function inputError(
  kind: ReportInputError["kind"],
  key: TrialKey,
): T.Result<never, ReportInputError> {
  const { runId, taskId, agent, augmentation } = key;
  return { ok: false, error: { kind, key: { runId, taskId, agent, augmentation } } };
}

function joinTrials(
  trials: readonly TrialRecord[],
  grades: readonly GradeRecord[],
): T.Result<readonly GradedTrial[], ReportInputError> {
  const gradeByKey = new Map<string, GradeRecord>();
  for (const grade of grades) {
    if (gradeByKey.has(trialKeyText(grade))) return inputError("duplicate_grade", grade);
    gradeByKey.set(trialKeyText(grade), grade);
  }
  const joined = new Map<string, GradedTrial>();
  for (const trial of trials) {
    const grade = gradeByKey.get(trialKeyText(trial));
    if (joined.has(trialKeyText(trial))) return inputError("duplicate_trial", trial);
    if (grade === undefined) return inputError("ungraded_trial", trial);
    joined.set(trialKeyText(trial), { trial, grade });
  }
  const orphan = grades.find((grade) => !joined.has(trialKeyText(grade)));
  if (orphan !== undefined) return inputError("orphan_grade", orphan);
  const sortedKeys = [...joined.keys()].sort(compareText);
  return { ok: true, value: sortedKeys.flatMap((key) => joined.get(key) ?? []) };
}

function reached(correctness: Correctness, stage: Stage): boolean {
  return FUNNEL[correctness.stage] >= FUNNEL[stage];
}

function isRelaxedEx(correctness: Correctness): boolean {
  if (reached(correctness, "strict_ex")) return true;
  return correctness.stage === "exec_valid" && correctness.relaxedEx;
}

function isCoincidentalFp(correctness: Correctness): boolean {
  return correctness.stage === "strict_ex" && correctness.error === "coincidental_fp";
}

// Unverified and unprofiled eligible trials score 0, so failures cannot drop out of the mean.
function efficiencyRollup(cohort: NonEmpty<GradedTrial>) {
  const eligible = cohort.filter(({ grade }) => grade.efficiency.kind !== "ineligible");
  const pool = nonEmpty(eligible.map(({ grade }) => grade.efficiency));
  const score = (read: (profiled: Profiled) => number): number | null =>
    pool === null ? null : mean(mapNonEmpty(pool, (g) => (g.kind === "profiled" ? read(g) : 0)));
  const share = (test: (profiled: Profiled) => boolean): number | null =>
    pool === null
      ? null
      : pool.filter((g) => g.kind === "profiled" && test(g)).length / pool.length;
  return {
    bufferEfficiencyScore: score((profiled) => profiled.bufferScore),
    timeEfficiencyScore: score((profiled) => profiled.timeScore),
    mostEfficientRate: share((profiled) => profiled.mostEfficient),
    beatsGoldRate: share((profiled) => profiled.work.logicalWork < profiled.goldWork.logicalWork),
  };
}

function floorWork(logicalWork: number): number {
  return Math.max(logicalWork, MIN_LOGICAL_WORK);
}

// An incorrect or unprofiled optimize submission counts as 1.0x so failures still weigh in.
function baselineSpeedup(efficiency: EfficiencyGrade): number {
  if (efficiency.kind !== "profiled" || efficiency.baselineWork === null) return 1;
  return floorWork(efficiency.baselineWork.logicalWork) / floorWork(efficiency.work.logicalWork);
}

function track4GeomeanSpeedup(cohort: NonEmpty<GradedTrial>): number | null {
  const optimize = cohort.filter(({ grade }) => grade.track === "optimize");
  const speedups = nonEmpty(optimize.map(({ grade }) => baselineSpeedup(grade.efficiency)));
  return speedups === null ? null : geomean(speedups);
}

function timing(cohort: NonEmpty<GradedTrial>) {
  const ttfq = mapNonEmpty(cohort, ({ trial }) => trial.ledger.ttfqMs);
  const ttfs = nonEmpty(cohort.flatMap(({ trial }) => trial.ledger.ttfsMs ?? []));
  return {
    p50TtfqMs: percentile(ttfq, MEDIAN_PERCENT),
    p90TtfqMs: percentile(ttfq, P90_PERCENT),
    p50TtfsMs: ttfs === null ? null : percentile(ttfs, MEDIAN_PERCENT),
    meanLlmNetworkMs: mean(mapNonEmpty(cohort, ({ trial }) => trial.ledger.llmNetworkMs)),
    meanDbExecMs: mean(mapNonEmpty(cohort, ({ trial }) => trial.ledger.dbExecMs)),
  };
}

function cohortCost(cohort: NonEmpty<GradedTrial>, verifiedCount: number): CohortCost {
  const costs = cohort.map(({ trial }) => trial.cost);
  const unpriced = costs.flatMap((cost) => (cost.kind === "unpriced" ? [cost] : []));
  if (unpriced.length > 0) {
    const models = [...new Set(unpriced.flatMap((cost) => cost.models))].sort(compareText);
    return { kind: "unpriced", unpricedTrials: unpriced.length, models };
  }
  const usd = costs.flatMap((cost) => (cost.kind === "priced" ? [cost.usd] : []));
  const totalCostUsd = usd.reduce((sum, value) => sum + value, 0);
  return {
    kind: "priced",
    totalCostUsd,
    meanCostUsd: totalCostUsd / cohort.length,
    costPerVerifiedQueryUsd: verifiedCount === 0 ? null : totalCostUsd / verifiedCount,
  };
}

function summarize(cohort: NonEmpty<GradedTrial>): Summary {
  const count = (test: (graded: GradedTrial) => boolean): number => cohort.filter(test).length;
  const share = (test: (correctness: Correctness) => boolean): number =>
    count(({ grade }) => test(grade.correctness)) / cohort.length;
  const verifiedCount = count(({ grade }) => grade.correctness.stage === "verified_ex");
  return {
    trialCount: cohort.length,
    unverifiedTrials: count(({ trial }) => trial.statsProvenance === "cli_stream_unverified"),
    verifiedExRate: verifiedCount / cohort.length,
    strictExRate: share((correctness) => reached(correctness, "strict_ex")),
    relaxedExRate: share(isRelaxedEx),
    coincidentalFpRate: share(isCoincidentalFp),
    execValidRate: share((correctness) => reached(correctness, "exec_valid")),
    ...efficiencyRollup(cohort),
    track4GeomeanSpeedup: track4GeomeanSpeedup(cohort),
    ...timing(cohort),
    cost: cohortCost(cohort, verifiedCount),
  };
}

function deltaRow(group: string, baseline: Entry, compared: Entry): DeltaRow | null {
  const tasksOf = (entry: Entry): Set<T.TaskId> => new Set(entry.cohort.map((g) => g.trial.taskId));
  const baselineTasks = tasksOf(baseline);
  const comparedTasks = tasksOf(compared);
  const baselineShared = nonEmpty(baseline.cohort.filter((g) => comparedTasks.has(g.trial.taskId)));
  const comparedShared = nonEmpty(compared.cohort.filter((g) => baselineTasks.has(g.trial.taskId)));
  if (baselineShared === null || comparedShared === null) return null;
  return {
    group,
    baseline: baseline.label,
    compared: compared.label,
    sharedTasks: new Set(baselineShared.map((g) => g.trial.taskId)).size,
    baselineSummary: summarize(baselineShared),
    comparedSummary: summarize(comparedShared),
  };
}

function augmentationDeltas(entries: readonly Entry[]): readonly DeltaRow[] {
  const rawByAgent = new Map(
    entries.filter((e) => e.augmentation === RAW_AUGMENTATION).map((e) => [e.agent, e]),
  );
  return entries.flatMap((entry) => {
    const raw = rawByAgent.get(entry.agent);
    if (raw === undefined || entry === raw) return [];
    return deltaRow(entry.agent, raw, entry) ?? [];
  });
}

type HarnessClass = "cli" | "api-agent" | "oneshot";

function harnessClass(harness: HarnessSpec): HarnessClass {
  switch (harness.kind) {
    case "cli":
    case "cmd":
      return "cli";
    case "api-agent":
      return harness.maxTurns === 1 ? "oneshot" : "api-agent";
  }
}

function harnessDeltas(
  entries: readonly Entry[],
  configs: NonEmpty<RunConfigSnapshot>,
): readonly DeltaRow[] {
  const presets = configs.flatMap((config) => config.agents);
  const presetByName = new Map(presets.map((preset) => [preset.name, preset]));
  const classified = entries.flatMap((entry) => {
    const preset = presetByName.get(entry.agent);
    if (preset === undefined) return [];
    return [{ entry, model: preset.model, harness: harnessClass(preset.harness) }];
  });
  const baselines = classified.filter((c) => c.harness !== "cli");
  return classified
    .filter((c) => c.harness === "cli")
    .flatMap((cli) =>
      baselines
        .filter((b) => b.model === cli.model && b.entry.augmentation === cli.entry.augmentation)
        .flatMap((b) => {
          const row = deltaRow(cli.model, b.entry, cli.entry);
          return row === null ? [] : [{ ...row, baseline: `${row.baseline} (${b.harness})` }];
        }),
    );
}

function breakdown(
  entries: readonly Entry[],
  keysOf: (graded: GradedTrial) => readonly string[],
  order: Readonly<Record<string, number>> = {},
): Breakdown {
  const rank = (key: string): number => order[key] ?? 0;
  const present = new Set(entries.flatMap((entry) => entry.cohort.flatMap(keysOf)));
  const columns = [...present].sort((a, b) => rank(a) - rank(b) || compareText(a, b));
  const rows = entries.map((entry) => {
    const groups = groupBy(entry.cohort, keysOf);
    const cells = columns.map((column) => {
      const cohort = groups.get(column);
      return cohort === undefined ? null : summarize(cohort);
    });
    return { label: entry.label, cells };
  });
  return { columns, rows };
}

function bestWorkByTask(entry: Entry): ReadonlyMap<T.TaskId, number> {
  const best = new Map<T.TaskId, number>();
  for (const { trial, grade } of entry.cohort) {
    if (grade.efficiency.kind !== "profiled") continue;
    const work = floorWork(grade.efficiency.work.logicalWork);
    best.set(trial.taskId, Math.min(work, best.get(trial.taskId) ?? work));
  }
  return best;
}

function workRatio(
  row: ReadonlyMap<T.TaskId, number>,
  column: ReadonlyMap<T.TaskId, number>,
): WorkRatio | null {
  const ratios = [...row].flatMap(([taskId, work]) => {
    const other = column.get(taskId);
    return other === undefined ? [] : [work / other];
  });
  const shared = nonEmpty(ratios);
  return shared === null ? null : { geomean: geomean(shared), sharedTasks: shared.length };
}

function workRatioGrid(entries: readonly Entry[]): Grid<WorkRatio | null> {
  const best = entries.map((entry) => ({ label: entry.label, work: bestWorkByTask(entry) }));
  return {
    columns: best.map(({ label }) => label),
    rows: best.map((row) => ({
      label: row.label,
      cells: best.map((column) => (column === row ? null : workRatio(row.work, column.work))),
    })),
  };
}

function byLeaderboardRank(a: Entry, b: Entry): number {
  const verifiedGap = b.summary.verifiedExRate - a.summary.verifiedExRate;
  return verifiedGap !== 0 ? verifiedGap : compareText(a.label, b.label);
}

function errorCategories({ trial, grade }: GradedTrial): readonly string[] {
  if (isTainted(trial)) return [TAINTED];
  return grade.correctness.stage === "verified_ex" ? [] : [grade.correctness.error];
}

export function buildReportStats(
  configs: NonEmpty<RunConfigSnapshot>,
  trials: readonly TrialRecord[],
  grades: readonly GradeRecord[],
): T.Result<ReportStats, ReportInputError> {
  const joined = joinTrials(trials, grades);
  if (!joined.ok) return joined;
  const groups = groupBy(joined.value.map(charged), ({ trial }) => [entryLabel(trial)]);
  const labelled = [...groups].sort(([a], [b]) => compareText(a, b));
  const entries = labelled.map(([label, cohort]): Entry => {
    const { agent, augmentation } = cohort[0].trial;
    return { label, agent, augmentation, cohort, summary: summarize(cohort) };
  });
  const ranked = [...entries].sort(byLeaderboardRank);
  const leaderboard = ranked.filter((entry) => entry.summary.unverifiedTrials === 0);
  const unverified = ranked.filter((entry) => entry.summary.unverifiedTrials > 0);
  const ordered = [...leaderboard, ...unverified];
  const breakdowns = {
    track: breakdown(ordered, ({ grade }) => [grade.track], TRACK_ORDER),
    difficulty: breakdown(ordered, ({ grade }) => [grade.difficulty], DIFFICULTY_ORDER),
    featureTag: breakdown(ordered, ({ grade }) => grade.featureTags),
    errorCategory: breakdown(ordered, errorCategories),
  };
  return {
    ok: true,
    value: {
      configs,
      runIds: [...new Set(joined.value.map(({ trial }) => trial.runId))].sort(compareText),
      leaderboard,
      unverified,
      augmentationDeltas: augmentationDeltas(entries),
      harnessDeltas: harnessDeltas(entries, configs),
      breakdowns,
      workRatios: workRatioGrid(ordered),
      tainted: joined.value.filter(({ trial }) => isTainted(trial)),
      trials: joined.value,
    },
  };
}
