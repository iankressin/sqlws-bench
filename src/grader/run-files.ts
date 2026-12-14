import { mkdir } from "node:fs/promises";
import path from "node:path";
import type * as T from "../types.ts";
import type { RunConfigSnapshot } from "../types/run.ts";
import { isRunId } from "../types.ts";

export const RUN_FILES = {
  config: "config.json",
  tasks: "tasks.jsonl",
  trials: "trials.jsonl",
  grades: "grades.jsonl",
} as const;

type JsonObject = Readonly<Record<string, unknown>>;
export type Choices<K extends string> = Readonly<Record<K, true>>;
// where is the path of value inside its file, such as grades.jsonl:3.correctness.
export interface Node {
  readonly where: string;
  readonly value: JsonObject;
}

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

export function fail(where: string, problem: string): never {
  throw new Error(`${where}: ${problem}`);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function node(value: unknown, where: string): Node {
  return isObject(value) ? { where, value } : fail(where, "expected an object");
}

export const child = (n: Node, key: string): Node => node(n.value[key], `${n.where}.${key}`);

export function text(value: unknown, where: string): string {
  return typeof value === "string" ? value : fail(where, "expected a string");
}

export const str = (n: Node, key: string): string => text(n.value[key], `${n.where}.${key}`);

export function num(n: Node, key: string): number {
  const value = n.value[key];
  const finite = typeof value === "number" && Number.isFinite(value);
  return finite ? value : fail(`${n.where}.${key}`, "expected a finite number");
}

export function bool(n: Node, key: string): boolean {
  const value = n.value[key];
  return typeof value === "boolean" ? value : fail(`${n.where}.${key}`, "expected a boolean");
}

export function nullable<V>(n: Node, key: string, read: (n: Node, key: string) => V): V | null {
  return n.value[key] === null ? null : read(n, key);
}

export function items<V>(
  value: unknown,
  where: string,
  read: (item: unknown, at: string) => V,
): V[] {
  if (!Array.isArray(value)) return fail(where, "expected a list");
  return value.map((item: unknown, index) => read(item, `${where}[${index}]`));
}

export function list<V>(n: Node, key: string, read: (item: unknown, at: string) => V): V[] {
  return items(n.value[key], `${n.where}.${key}`, read);
}

export function choice<K extends string>(value: unknown, where: string, choices: Choices<K>): K {
  for (const known in choices) if (known === value) return known;
  return fail(where, `expected one of ${Object.keys(choices).join("|")}`);
}

export const oneOf = <K extends string>(n: Node, key: string, choices: Choices<K>): K =>
  choice(n.value[key], `${n.where}.${key}`, choices);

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

export function parseJson(source: string, where: string): Node {
  try {
    const value: unknown = JSON.parse(source);
    return node(value, where);
  } catch (cause) {
    if (cause instanceof SyntaxError) throw new Error(`${where}: invalid JSON`, { cause });
    throw cause;
  }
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
