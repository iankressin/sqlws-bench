import type { DbError, EfficiencyGrade, Result, WorkMetrics } from "../types.ts";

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

const workOf = (metrics: WorkMetrics): number =>
  Math.max(metrics.logicalWork, MIN_LOGICAL_WORK_UNITS);
const timeOf = (metrics: WorkMetrics): number => Math.max(metrics.execMs, MIN_EXEC_MS);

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
