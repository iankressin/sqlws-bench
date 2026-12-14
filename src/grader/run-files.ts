import { mkdir } from "node:fs/promises";
import path from "node:path";
import type * as T from "../types.ts";
import type { RunConfigSnapshot } from "../types/run.ts";
import { isRunId } from "../types.ts";
import {
  child,
  type Choices,
  fail,
  list,
  type Node,
  node,
  nullable,
  num,
  oneOf,
  parseJson,
  str,
  text,
} from "../types/json.ts";

export const RUN_FILES = {
  config: "config.json",
  tasks: "tasks.jsonl",
  trials: "trials.jsonl",
  grades: "grades.jsonl",
} as const;

const PROFILES: Choices<T.ExecutionProfile> = { smoke: true, core: true, full: true };
const ACCESS_MODES: Choices<T.AccessMode> = { "live-db": true, "schema-only": true };
const PROVIDERS: Choices<T.ProviderId> = {
  anthropic: true,
  openai: true,
  xai: true,
  gemini: true,
  moonshot: true,
  openrouter: true,
};
const HARNESS_KINDS: Choices<T.HarnessSpec["kind"]> = { cli: true, "api-agent": true, cmd: true };
const CLI_HARNESSES: Choices<T.CliHarnessId> = {
  "claude-code": true,
  codex: true,
  "gemini-cli": true,
  "grok-cli": true,
  pi: true,
  agy: true,
  hermes: true,
};
const API_STYLES: Choices<T.ApiStyle> = {
  "openai-chat": true,
  "openai-responses": true,
  "anthropic-messages": true,
  gemini: true,
};

function stringMap(n: Node): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.keys(n.value).map((key) => [key, str(n, key)]));
}

function harnessSpec(n: Node): T.HarnessSpec {
  const kind = oneOf(n, "kind", HARNESS_KINDS);
  switch (kind) {
    case "cli":
      return { kind, id: oneOf(n, "id", CLI_HARNESSES) };
    case "api-agent":
      return { kind, apiStyle: oneOf(n, "apiStyle", API_STYLES), maxTurns: num(n, "maxTurns") };
    case "cmd":
      return {
        kind,
        binary: str(n, "binary"),
        argsTemplate: list(n, "argsTemplate", text),
        rawEnv: stringMap(child(n, "rawEnv")),
        skillDir: nullable(n, "skillDir", str),
        mcpConfigTemplate: nullable(n, "mcpConfigTemplate", str),
      };
  }
}

function agentPreset(value: unknown, where: string): T.AgentPreset {
  const n = node(value, where);
  return {
    name: str(n, "name"),
    provider: oneOf(n, "provider", PROVIDERS),
    model: str(n, "model"),
    allowedModels: list(n, "allowedModels", text),
    harness: harnessSpec(child(n, "harness")),
  };
}

function runConfig(n: Node): RunConfigSnapshot {
  const runId = str(n, "runId");
  if (!isRunId(runId)) return fail(`${n.where}.runId`, "expected a run id");
  const augmentation = child(n, "augmentation");
  return {
    runId,
    startedAtIso: str(n, "startedAtIso"),
    executionProfile: oneOf(n, "executionProfile", PROFILES),
    accessMode: oneOf(n, "accessMode", ACCESS_MODES),
    augmentation: {
      profile: str(augmentation, "profile"),
      digestSha256: str(augmentation, "digestSha256"),
    },
    agents: list(n, "agents", agentPreset),
    manifestSha256: str(n, "manifestSha256"),
    pricingSha256: str(n, "pricingSha256"),
    sbxVersion: str(n, "sbxVersion"),
    templateDigest: str(n, "templateDigest"),
    harnessVersions: stringMap(child(n, "harnessVersions")),
    dbSettings: stringMap(child(n, "dbSettings")),
  };
}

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
