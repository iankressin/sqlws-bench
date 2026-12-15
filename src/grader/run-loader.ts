import path from "node:path";
import type { TaskId } from "../types/ids.ts";
import type { Result } from "../types/result.ts";
import type { DialectAdapter, WorkMetrics } from "../types/dialect.ts";
import type { TaskSpec } from "../types/task.ts";
import type { Clock } from "../types/ports.ts";
import type { RunConfigSnapshot } from "../types/run.ts";
import { isTainted, trialKeyText, type TrialRecord } from "../types/trial.ts";
import { readRunFile, RUN_FILES, type RunFileError } from "./run-files.ts";
import type { GradeRecord } from "../types/grade.ts";

export interface GradeConfig {
  readonly adapter: DialectAdapter;
  readonly clock: Clock;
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
  readonly task: TaskSpec;
  readonly trials: TrialRecord[];
}

interface LoadedRun {
  readonly groups: readonly TaskGroup[];
  readonly compareWorks: ReadonlyMap<TaskId, readonly WorkMetrics[]>;
}

const refuse = (kind: GradeRunError["kind"], message: string): Result<never, GradeRunError> => ({
  ok: false,
  error: { kind, message },
});

interface GradedRun {
  readonly config: RunConfigSnapshot;
  readonly trials: readonly TrialRecord[];
  readonly grades: readonly GradeRecord[];
}

async function readGradedRun(dir: string): Promise<Result<GradedRun, GradeRunError>> {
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

// A compared run must have run the same task manifest as the run it joins.
async function readComparedRun(
  dir: string,
  manifestSha256: string,
): Promise<Result<GradedRun, GradeRunError>> {
  const other = await readGradedRun(dir);
  if (!other.ok || other.value.config.manifestSha256 === manifestSha256) return other;
  return refuse("manifest_mismatch", `${dir} ran a different task manifest than this run`);
}

interface JoinedRuns {
  readonly configs: readonly [RunConfigSnapshot, ...RunConfigSnapshot[]];
  readonly trials: readonly TrialRecord[];
  readonly grades: readonly GradeRecord[];
}

// The report reads the run first, then each compared run, and joins their trials and grades.
export async function readJoinedRuns(
  runDir: string,
  compareRunDirs: readonly string[],
): Promise<Result<JoinedRuns, GradeRunError>> {
  const run = await readGradedRun(runDir);
  if (!run.ok) return run;
  const configs: [RunConfigSnapshot, ...RunConfigSnapshot[]] = [run.value.config];
  const trials = [...run.value.trials];
  const grades = [...run.value.grades];
  for (const dir of compareRunDirs) {
    const other = await readComparedRun(dir, run.value.config.manifestSha256);
    if (!other.ok) return other;
    configs.push(other.value.config);
    trials.push(...other.value.trials);
    grades.push(...other.value.grades);
  }
  return { ok: true, value: { configs, trials, grades } };
}

// A compared run adds the work of its verified, untainted submissions to each task's pool.
async function readCompareWorks(
  config: GradeConfig,
  manifestSha256: string,
): Promise<Result<LoadedRun["compareWorks"], GradeRunError>> {
  const works = new Map<TaskId, WorkMetrics[]>();
  for (const dir of config.compareRunDirs) {
    const other = await readComparedRun(dir, manifestSha256);
    if (!other.ok) return other;
    const tainted = new Set(other.value.trials.filter(isTainted).map(trialKeyText));
    for (const grade of other.value.grades) {
      if (grade.efficiency.kind !== "profiled" || tainted.has(trialKeyText(grade))) continue;
      works.set(grade.taskId, [...(works.get(grade.taskId) ?? []), grade.efficiency.work]);
    }
  }
  return { ok: true, value: works };
}

export async function loadRun(
  runDir: string,
  config: GradeConfig,
): Promise<Result<LoadedRun, GradeRunError>> {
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
  const groups = new Map<TaskId, TaskGroup>();
  const seen = new Set<string>();
  for (const trial of trials.value) {
    const task = taskById.get(trial.taskId);
    const label = `trial ${trial.agent}@${trial.augmentation} on ${trial.taskId}`;
    if (task === undefined) return refuse("unknown_task", `${label} is not in ${tasksFile}`);
    const key = trialKeyText(trial);
    if (seen.has(key)) return refuse("duplicate_trial", `${label} is recorded twice`);
    seen.add(key);
    const group = groups.get(task.id) ?? { task, trials: [] };
    group.trials.push(trial);
    groups.set(task.id, group);
  }
  const compareWorks = await readCompareWorks(config, digestSha256);
  if (!compareWorks.ok) return compareWorks;
  return { ok: true, value: { groups: [...groups.values()], compareWorks: compareWorks.value } };
}
