import path from "node:path";
import type * as T from "../types.ts";
import { readGradeRecords } from "./grade-records.ts";
import { readRunConfig, RUN_FILES } from "./run-files.ts";

// Trials and the manifest belong to layers the grader may not import, so their readers come in.
export interface GradeConfig {
  readonly adapter: T.DialectAdapter;
  readonly clock: T.Clock;
  readonly compareRunDirs: readonly string[];
  readonly readManifest: (file: string) => Promise<T.Result<T.TaskManifest, string>>;
  readonly readTrials: (file: string) => Promise<readonly T.TrialRecord[]>;
}

export interface GradeRunError {
  readonly kind:
    | "manifest_unreadable"
    | "manifest_mismatch"
    | "unknown_task"
    | "duplicate_trial"
    | "compare_run_ungraded"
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

export async function loadRun(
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
