import type {
  DbError,
  EfficiencyGrade,
  GradeRecord,
  Result,
  TaskId,
  WorkMetrics,
} from "../types.ts";

const MIN_LOGICAL_WORK_UNITS = 1;
const MIN_EXEC_MS = 0.1;
const SCORE_SCALE = 100;
const MOST_EFFICIENT_WORK_RATIO = 1.05;
const MOST_EFFICIENT_TIME_RATIO = 1.1;
const MOST_EFFICIENT_TIME_SLACK_MS = 0.5;

export interface TaskProfiles {
  readonly referenceWorks: readonly [WorkMetrics, ...WorkMetrics[]];
  readonly baselineWork: WorkMetrics | null;
  // One entry per trial on the task. null marks a trial that is not verified_ex and so has no profile.
  readonly trials: readonly (Result<WorkMetrics, DbError> | null)[];
}

// Each ratio is a numerator over a denominator: baseline over agent for Track 4 speedups, the
// first agent over the second for head-to-head comparisons.
interface RatioSummary {
  readonly tasks: number;
  readonly workGeomean: number;
  readonly workMedian: number;
  readonly timeGeomean: number;
  readonly timeMedian: number;
}

interface Ratio {
  readonly work: number;
  readonly time: number;
}

const UNCHANGED: Ratio = { work: 1, time: 1 };

const workOf = (metrics: WorkMetrics): number =>
  Math.max(metrics.logicalWork, MIN_LOGICAL_WORK_UNITS);
const timeOf = (metrics: WorkMetrics): number => Math.max(metrics.execMs, MIN_EXEC_MS);
const ratioOf = (numerator: WorkMetrics, denominator: WorkMetrics): Ratio => ({
  work: workOf(numerator) / workOf(denominator),
  time: timeOf(numerator) / timeOf(denominator),
});

function lighter(a: WorkMetrics, b: WorkMetrics): WorkMetrics {
  if (workOf(a) !== workOf(b)) return workOf(a) < workOf(b) ? a : b;
  return timeOf(a) <= timeOf(b) ? a : b;
}

// The pool holds every verified submission, the scored one included, so a score never passes 100
// even when an agent beats a slow gold query by 50x.
export function gradeTaskEfficiency(task: TaskProfiles): EfficiencyGrade[] {
  const goldWork = task.referenceWorks.reduce(lighter);
  const pool = [
    goldWork,
    ...task.trials.flatMap((trial) => (trial?.ok === true ? [trial.value] : [])),
  ];
  const poolBestLogicalWork = Math.min(...pool.map(workOf));
  const poolBestExecMs = Math.min(...pool.map(timeOf));
  const timeLimit = Math.max(
    poolBestExecMs * MOST_EFFICIENT_TIME_RATIO,
    poolBestExecMs + MOST_EFFICIENT_TIME_SLACK_MS,
  );
  return task.trials.map((trial): EfficiencyGrade => {
    if (trial === null) return { kind: "unverified" };
    if (!trial.ok) return { kind: "profile_failed", error: trial.error };
    const work = trial.value;
    return {
      kind: "profiled",
      work,
      goldWork,
      baselineWork: task.baselineWork,
      poolBestLogicalWork,
      poolBestExecMs,
      bufferScore: SCORE_SCALE * Math.sqrt(poolBestLogicalWork / workOf(work)),
      timeScore: SCORE_SCALE * Math.sqrt(poolBestExecMs / timeOf(work)),
      mostEfficient:
        workOf(work) <= poolBestLogicalWork * MOST_EFFICIENT_WORK_RATIO &&
        timeOf(work) <= timeLimit,
    };
  });
}

const mean = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + value, 0) / values.length;
const geomean = (values: readonly number[]): number => Math.exp(mean(values.map(Math.log)));

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
  const lower = sorted[Math.ceil(sorted.length / 2) - 1] ?? Number.NaN;
  return (lower + upper) / 2;
}

function summarize(ratios: readonly Ratio[]): RatioSummary | null {
  if (ratios.length === 0) return null;
  const work = ratios.map((ratio) => ratio.work);
  const time = ratios.map((ratio) => ratio.time);
  return {
    tasks: ratios.length,
    workGeomean: geomean(work),
    workMedian: median(work),
    timeGeomean: geomean(time),
    timeMedian: median(time),
  };
}

// Every eligible task counts, and a task the agent did not verify scores 0, so skipping hard
// tasks cannot raise an average.
export function rollupEfficiency(grades: readonly GradeRecord[]): {
  readonly eligibleTasks: number;
  readonly bufferEfficiencyScore: number;
  readonly timeEfficiencyScore: number;
  readonly mostEfficientRate: number;
} | null {
  const eligible = grades.flatMap((grade) =>
    grade.efficiency.kind === "ineligible" ? [] : [grade.efficiency],
  );
  if (eligible.length === 0) return null;
  const profiled = eligible.flatMap((grade) => (grade.kind === "profiled" ? [grade] : []));
  const total = (pick: (grade: (typeof profiled)[number]) => number): number =>
    profiled.reduce((sum, grade) => sum + pick(grade), 0) / eligible.length;
  return {
    eligibleTasks: eligible.length,
    bufferEfficiencyScore: total((grade) => grade.bufferScore),
    timeEfficiencyScore: total((grade) => grade.timeScore),
    mostEfficientRate: total((grade) => (grade.mostEfficient ? SCORE_SCALE : 0)),
  };
}

// charged counts every Track 4 task and charges an unsolved one 1.0x. solved keeps solved tasks only.
export function track4Speedup(grades: readonly GradeRecord[]): {
  readonly charged: RatioSummary | null;
  readonly solved: RatioSummary | null;
} {
  const tasks = grades.filter(
    (grade) => grade.track === "optimize" && grade.efficiency.kind !== "ineligible",
  );
  const solved = tasks.flatMap(({ efficiency }) =>
    efficiency.kind === "profiled" && efficiency.baselineWork !== null
      ? [ratioOf(efficiency.baselineWork, efficiency.work)]
      : [],
  );
  const unsolved = Array.from({ length: tasks.length - solved.length }, () => UNCHANGED);
  return { charged: summarize([...solved, ...unsolved]), solved: summarize(solved) };
}

export function pairwiseWorkRatio(
  first: readonly GradeRecord[],
  second: readonly GradeRecord[],
): RatioSummary | null {
  const secondWork = new Map<TaskId, WorkMetrics>();
  for (const { taskId, efficiency } of second) {
    if (efficiency.kind === "profiled") secondWork.set(taskId, efficiency.work);
  }
  return summarize(
    first.flatMap(({ taskId, efficiency }) => {
      const other = secondWork.get(taskId);
      return efficiency.kind === "profiled" && other !== undefined
        ? [ratioOf(efficiency.work, other)]
        : [];
    }),
  );
}
