import { mkdir } from "node:fs/promises";
import path from "node:path";
import type * as T from "../types.ts";
import type { RunConfigSnapshot } from "../types/run.ts";
import { runConfig } from "../types/artifacts/run-config.ts";
import { parseJson } from "../types/json.ts";

export const RUN_FILES = {
  config: "config.json",
  tasks: "tasks.jsonl",
  trials: "trials.jsonl",
  grades: "grades.jsonl",
} as const;

export async function readRunConfig(file: string): Promise<RunConfigSnapshot> {
  return runConfig(parseJson(await Bun.file(file).text(), file));
}

export async function writeRunConfig(file: string, config: RunConfigSnapshot): Promise<void> {
  await Bun.write(file, `${JSON.stringify(config, null, 2)}\n`);
}

const SETTINGS_CAPS: T.ExecCaps = { timeoutMs: 10_000, maxRows: 100, maxBytes: 64 * 1024 };
// Each query returns name and value rows for the settings that shape plans, timings and page counts.
const SETTINGS_SQL: Readonly<Record<T.DialectId, string>> = {
  postgres: `SELECT name, setting FROM pg_settings WHERE name IN ('server_version', 'shared_buffers',
    'work_mem', 'max_parallel_workers_per_gather', 'random_page_cost', 'jit', 'autovacuum',
    'track_activities', 'TimeZone') ORDER BY name`,
};

export async function readDbSettings(
  adapter: T.DialectAdapter,
  dbId: T.DbId,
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
  readonly readTrials: (file: string) => Promise<readonly T.TrialKey[]>;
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
): Promise<T.Result<{ dir: string; runId: T.RunId; completed: readonly T.TrialKey[] }, string>> {
  const { resumeDir, fresh } = opening;
  if (resumeDir === null) {
    const dir = path.join(opening.runsDir, fresh.runId);
    await mkdir(dir, { recursive: true });
    await Bun.write(path.join(dir, RUN_FILES.tasks), Bun.file(opening.tasksFile));
    await writeRunConfig(path.join(dir, RUN_FILES.config), fresh);
    return { ok: true, value: { dir, runId: fresh.runId, completed: [] } };
  }
  const snapshot = await readRunConfig(path.join(resumeDir, RUN_FILES.config));
  if (!sameSetup(snapshot, fresh)) {
    return { ok: false, error: "the flags, manifest or environment differ from the resumed run" };
  }
  const completed = await opening.readTrials(path.join(resumeDir, RUN_FILES.trials));
  return { ok: true, value: { dir: resumeDir, runId: snapshot.runId, completed } };
}
