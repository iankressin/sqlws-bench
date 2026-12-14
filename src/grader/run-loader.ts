import path from "node:path";
import type * as T from "../types.ts";
import type { RunConfigSnapshot } from "../types/run.ts";
import { readRunFile, RUN_FILES, type RunFileError } from "./run-files.ts";

export interface GradeConfig {
  readonly adapter: T.DialectAdapter;
  readonly clock: T.Clock;
  readonly compareRunDirs: readonly string[];
}

export interface GradeRunError {
  readonly kind:
    | RunFileError["kind"]
    | "manifest_mismatch"
    | "unknown_task"
    | "duplicate_trial"
    | "run_ungraded"
    | "trials_ungraded";
  readonly message: string;
}

export interface TaskGroup {
  readonly task: T.TaskSpec;
  readonly trials: T.TrialRecord[];
}

interface LoadedRun {
  readonly groups: readonly TaskGroup[];
  readonly compareWorks: ReadonlyMap<T.TaskId, readonly T.WorkMetrics[]>;
}

export const keyOf = (key: T.TrialKey): string =>
  JSON.stringify([key.runId, key.taskId, key.agent, key.augmentation]);
export const isTainted = (trial: T.TrialRecord): boolean => trial.ledger.taintReasons.length > 0;
const refuse = (kind: GradeRunError["kind"], message: string): T.Result<never, GradeRunError> => ({
  ok: false,
  error: { kind, message },
});

interface GradedRun {
  readonly config: RunConfigSnapshot;
  readonly trials: readonly T.TrialRecord[];
  readonly grades: readonly T.GradeRecord[];
}

export async function readGradedRun(dir: string): Promise<T.Result<GradedRun, GradeRunError>> {
  const config = await readRunFile(dir, "config");
  if (!config.ok) return config;
  const grades = await readRunFile(dir, "grades");
  if (!grades.ok && grades.error.kind === "missing_file") {
    return refuse("run_ungraded", `${dir} has no grades; run sqlbench grade first`);
  }
  if (!grades.ok) return grades;
  const trials = await readRunFile(dir, "trials");
  if (!trials.ok) return trials;
  return { ok: true, value: { config: config.value, trials: trials.value, grades: grades.value } };
}

// A compared run adds the work of its verified, untainted submissions to each task's pool.
async function readCompareWorks(
  config: GradeConfig,
  manifestSha256: string,
): Promise<T.Result<LoadedRun["compareWorks"], GradeRunError>> {
  const works = new Map<T.TaskId, T.WorkMetrics[]>();
  for (const dir of config.compareRunDirs) {
    const other = await readGradedRun(dir);
    if (!other.ok) return other;
    if (other.value.config.manifestSha256 !== manifestSha256) {
      return refuse("manifest_mismatch", `${dir} ran a different task manifest than this run`);
    }
    const tainted = new Set(other.value.trials.filter(isTainted).map(keyOf));
    for (const grade of other.value.grades) {
      if (grade.efficiency.kind !== "profiled" || tainted.has(keyOf(grade))) continue;
      works.set(grade.taskId, [...(works.get(grade.taskId) ?? []), grade.efficiency.work]);
    }
  }
  return { ok: true, value: works };
}

export async function loadRun(
  runDir: string,
  config: GradeConfig,
): Promise<T.Result<LoadedRun, GradeRunError>> {
  const snapshot = await readRunFile(runDir, "config");
  if (!snapshot.ok) return snapshot;
  const manifest = await readRunFile(runDir, "tasks");
  if (!manifest.ok) return manifest;
  const tasksFile = path.join(runDir, RUN_FILES.tasks);
  const { digestSha256, tasks } = manifest.value;
  if (digestSha256 !== snapshot.value.manifestSha256) {
    const recorded = `the run recorded ${snapshot.value.manifestSha256}`;
    return refuse("manifest_mismatch", `${tasksFile} hashes to ${digestSha256}, but ${recorded}`);
  }
  const trials = await readRunFile(runDir, "trials");
  if (!trials.ok) return trials;
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const groups = new Map<T.TaskId, TaskGroup>();
  const seen = new Set<string>();
  for (const trial of trials.value) {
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
