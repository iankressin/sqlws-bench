import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { DbId, RunId } from "../types/ids.ts";
import type { Result } from "../types/result.ts";
import type { DialectAdapter, DialectId, ExecCaps } from "../types/dialect.ts";
import type { TaskManifest } from "../types/task.ts";
import type { RunConfigSnapshot } from "../types/run.ts";
import { decodeGrades } from "../types/artifacts/grades.ts";
import { decodeRunConfig } from "../types/artifacts/run-config.ts";
import { decodeTaskManifest } from "../types/artifacts/tasks.ts";
import { decodeTrials } from "../types/artifacts/trials.ts";
import type { GradeRecord } from "../types/grade.ts";
import type { TrialKey, TrialRecord } from "../types/trial.ts";

interface RunArtifacts {
  readonly config: RunConfigSnapshot;
  readonly tasks: TaskManifest;
  readonly trials: readonly TrialRecord[];
  readonly grades: readonly GradeRecord[];
}

type RunFile = keyof RunArtifacts;

export const RUN_FILES = {
  config: "config.json",
  tasks: "tasks.jsonl",
  trials: "trials.jsonl",
  grades: "grades.jsonl",
} as const satisfies Record<RunFile, string>;

const DECODERS: {
  readonly [K in RunFile]: (source: string, where: string) => Result<RunArtifacts[K], string>;
} = {
  config: decodeRunConfig,
  tasks: decodeTaskManifest,
  trials: decodeTrials,
  grades: decodeGrades,
};

export interface RunFileError {
  readonly kind: "missing_file" | "invalid_file";
  readonly message: string;
}

// Absence is its own error, because each caller decides what a file that is not there yet means.
export async function readRunFile<K extends RunFile>(
  dir: string,
  kind: K,
): Promise<Result<RunArtifacts[K], RunFileError>> {
  const file = path.join(dir, RUN_FILES[kind]);
  const source = Bun.file(file);
  if (!(await source.exists())) {
    return { ok: false, error: { kind: "missing_file", message: `${file} is missing` } };
  }
  const decoded = DECODERS[kind](await source.text(), file);
  return decoded.ok
    ? decoded
    : { ok: false, error: { kind: "invalid_file", message: decoded.error } };
}

export async function writeRunConfig(file: string, config: RunConfigSnapshot): Promise<void> {
  await Bun.write(file, `${JSON.stringify(config, null, 2)}\n`);
}

const gradeLines = (grades: readonly GradeRecord[]): string =>
  grades.map((grade) => `${JSON.stringify(grade)}\n`).join("");

export async function writeGradeRecords(
  file: string,
  grades: readonly GradeRecord[],
): Promise<void> {
  await Bun.write(file, gradeLines(grades));
}

export async function appendGradeRecords(
  file: string,
  grades: readonly GradeRecord[],
): Promise<void> {
  await appendFile(file, gradeLines(grades));
}

const SETTINGS_CAPS: ExecCaps = { timeoutMs: 10_000, maxRows: 100, maxBytes: 64 * 1024 };
// Each query returns name and value rows for the settings that shape plans, timings and page counts.
const SETTINGS_SQL: Readonly<Record<DialectId, string>> = {
  postgres: `SELECT name, setting FROM pg_settings WHERE name IN ('server_version', 'shared_buffers',
    'work_mem', 'max_parallel_workers_per_gather', 'random_page_cost', 'jit', 'autovacuum',
    'track_activities', 'TimeZone') ORDER BY name`,
};

export async function readDbSettings(
  adapter: DialectAdapter,
  dbId: DbId,
): Promise<Readonly<Record<string, string>>> {
  const read = await adapter.executeReadOnly(dbId, SETTINGS_SQL[adapter.dialect], SETTINGS_CAPS);
  if (!read.ok) throw new Error(`reading database settings failed: ${read.error.message}`);
  const settings = read.value.table.rows.flatMap(([name, value]) =>
    name?.kind === "text" && value?.kind === "text" ? [[name.value, value.value] as const] : [],
  );
  return Object.fromEntries(settings);
}

interface RunOpening {
  readonly resumeDir: string | null;
  readonly runsDir: string;
  readonly tasksFile: string;
  readonly fresh: RunConfigSnapshot;
}

// Trials are only comparable inside one setup, so a resumed run must match in every field but these.
function sameSetup(a: RunConfigSnapshot, b: RunConfigSnapshot): boolean {
  const setup = (config: RunConfigSnapshot) => ({ ...config, runId: null, startedAtIso: null });
  return Bun.deepEquals(setup(a), setup(b));
}

// A new run gets a directory with its snapshot and a byte copy of the task manifest. A resumed
// run keeps its first snapshot, and completed lists the trials it already holds.
export async function openRunDir(
  opening: RunOpening,
): Promise<Result<{ dir: string; runId: RunId; completed: readonly TrialKey[] }, string>> {
  const { resumeDir, fresh } = opening;
  if (resumeDir === null) {
    const dir = path.join(opening.runsDir, fresh.runId);
    await mkdir(dir, { recursive: true });
    await Bun.write(path.join(dir, RUN_FILES.tasks), Bun.file(opening.tasksFile));
    await writeRunConfig(path.join(dir, RUN_FILES.config), fresh);
    return { ok: true, value: { dir, runId: fresh.runId, completed: [] } };
  }
  const snapshot = await readRunFile(resumeDir, "config");
  if (!snapshot.ok) return { ok: false, error: snapshot.error.message };
  if (!sameSetup(snapshot.value, fresh)) {
    return { ok: false, error: "the flags, manifest or environment differ from the resumed run" };
  }
  // A run that stopped before its first trial ended has no trials.jsonl, so none is complete.
  const trials = await readRunFile(resumeDir, "trials");
  if (!trials.ok && trials.error.kind === "invalid_file")
    return { ok: false, error: trials.error.message };
  const completed = trials.ok ? trials.value : [];
  return { ok: true, value: { dir: resumeDir, runId: snapshot.value.runId, completed } };
}
