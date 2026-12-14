import type { Result } from "../types/result.ts";
import type { DbError, WorkMetrics } from "../types/dialect.ts";
import type { EfficiencyGrade } from "../types/grade.ts";

const MIN_LOGICAL_WORK_UNITS = 1;
const MIN_EXEC_MS = 0.1;
const SCORE_SCALE = 100;
const MOST_EFFICIENT_WORK_RATIO = 1.05;
const MOST_EFFICIENT_TIME_RATIO = 1.1;
const MOST_EFFICIENT_TIME_SLACK_MS = 0.5;

type Profile = Result<WorkMetrics, DbError>;

// pool holds the verified, untainted work of every trial on the task, compared runs included.
export interface TaskPool {
  readonly referenceWorks: readonly [WorkMetrics, ...WorkMetrics[]];
  readonly baselineWork: WorkMetrics | null;
  readonly pool: readonly WorkMetrics[];
}

const workOf = (metrics: WorkMetrics): number =>
  Math.max(metrics.logicalWork, MIN_LOGICAL_WORK_UNITS);
const timeOf = (metrics: WorkMetrics): number => Math.max(metrics.execMs, MIN_EXEC_MS);

function lighter(a: WorkMetrics, b: WorkMetrics): WorkMetrics {
  if (workOf(a) !== workOf(b)) return workOf(a) < workOf(b) ? a : b;
  return timeOf(a) <= timeOf(b) ? a : b;
}

// A scored trial counts toward its own pool best, so a score never passes 100 even when an agent
// beats a slow gold query by 50x. null marks a trial that is not verified_ex and has no profile.
export function efficiencyGrader(task: TaskPool): (profile: Profile | null) => EfficiencyGrade {
  const goldWork = task.referenceWorks.reduce(lighter);
  const shared = [goldWork, ...task.pool];
  const sharedWork = Math.min(...shared.map(workOf));
  const sharedTime = Math.min(...shared.map(timeOf));
  return (profile) => {
    if (profile === null) return { kind: "unverified" };
    if (!profile.ok) return { kind: "profile_failed", error: profile.error };
    const work = profile.value;
    const poolBestLogicalWork = Math.min(sharedWork, workOf(work));
    const poolBestExecMs = Math.min(sharedTime, timeOf(work));
    const timeLimit = Math.max(
      poolBestExecMs * MOST_EFFICIENT_TIME_RATIO,
      poolBestExecMs + MOST_EFFICIENT_TIME_SLACK_MS,
    );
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
  };
}
