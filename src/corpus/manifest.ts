import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type * as T from "../types.ts";
import { isDbId, isTaskId } from "../types.ts";

export type Downloader = (url: string, destPath: string) => Promise<void>;

// The timeout covers the headers and the whole body, so a stalled mirror cannot hang prepare.
export function createDownloader(fetch: T.FetchFn, timeoutMs: number): Downloader {
  return async (url, destPath) => {
    const response = await fetch(new Request(url, { signal: AbortSignal.timeout(timeoutMs) }));
    if (!response.ok) throw new Error(`GET ${url} answered HTTP ${response.status}`);
    await Bun.write(destPath, response);
  };
}

export interface ProcessSpec {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

export type ProcessRunner = (spec: ProcessSpec) => Promise<T.Result<void, string>>;

const MAX_PROCESS_ERROR_CHARS = 2_000;
type HostExec = (
  spec: ProcessSpec,
) => Promise<{ readonly exitCode: number; readonly stderr: string }>;

export function createProcessRunner(exec: HostExec): ProcessRunner {
  return async (spec) => {
    const { exitCode, stderr } = await exec(spec);
    if (exitCode === 0) return { ok: true, value: undefined };
    return { ok: false, error: `exit ${exitCode}: ${stderr.slice(-MAX_PROCESS_ERROR_CHARS)}` };
  };
}

export interface IngestContext {
  readonly corpusDir: string;
  readonly cacheDir: string;
  readonly download: Downloader;
  readonly run: ProcessRunner;
}

// Track 2 tasks earn efficiency scoring only when their gold scans a table above a row floor.
type Efficiency = "never" | "large_tables" | "always";

// difficulty is null when the source has no label; prepare derives it from the AST tags.
export interface TaskDraft {
  readonly id: T.TaskId;
  readonly track: T.TrackId;
  readonly dbId: T.DbId;
  readonly question: string;
  readonly evidence: string | null;
  readonly goldSql: readonly [string, ...string[]];
  readonly baselineSql: string | null;
  readonly difficulty: T.Difficulty | null;
  readonly efficiency: Efficiency;
  readonly requiredTag: T.SqlFeatureTag | null;
  readonly referenceRows: readonly (readonly string[])[] | null;
  readonly source: T.TaskSource;
}

const GATED = Symbol("gated script");
// Only openScript and copyScript can build this, so a raw corpus path cannot reach host psql.
export type GatedScript = { readonly [GATED]: true; readonly file: string };
export type DatabasePlan = { readonly dbId: T.DbId; readonly scripts: readonly GatedScript[] };
export type Quarantine = { readonly id: string; readonly reason: string };

export interface TrackIngest {
  readonly databases: readonly DatabasePlan[];
  readonly tasks: readonly TaskDraft[];
  readonly quarantined: readonly Quarantine[];
  readonly notes: readonly string[];
}

type Choices<K extends string> = Readonly<Record<K, true>>;

const TRACKS: Choices<T.TrackId> = {
  functional: true,
  dirty_schema: true,
  warehouse: true,
  optimize: true,
};
const DIFFICULTIES: Choices<T.Difficulty> = { simple: true, moderate: true, hard: true };
const PROFILES: Choices<T.ExecutionProfile> = { smoke: true, core: true, full: true };
const DIALECTS: Choices<T.DialectId> = { postgres: true };
const FEATURE_TAGS: Choices<T.SqlFeatureTag> = {
  "joins>=3": true,
  window: true,
  cte: true,
  subquery: true,
  set_op: true,
  case_agg: true,
  ratio_div: true,
  null_trap: true,
  sargability: true,
  rewrite: true,
};

function keysOf<K extends string>(choices: Choices<K>): readonly K[] {
  const keys: K[] = [];
  for (const key in choices) keys.push(key);
  return keys;
}

export function brandTaskId(raw: string): T.TaskId {
  if (!isTaskId(raw)) throw new Error(`invalid task id ${JSON.stringify(raw)}`);
  return raw;
}

export function brandDbId(raw: string): T.DbId {
  if (!isDbId(raw)) throw new Error(`invalid database id ${JSON.stringify(raw)}`);
  return raw;
}

export function nonEmpty(items: readonly string[], what: string): readonly [string, ...string[]] {
  const [first, ...rest] = items;
  if (first === undefined) throw new Error(`${what}: expected at least one SQL text`);
  return [first, ...rest];
}

export function jsonField(record: unknown, key: string, where: string): unknown {
  if (typeof record !== "object" || record === null || !(key in record)) {
    throw new Error(`${where}: missing field "${key}"`);
  }
  return Reflect.get(record, key);
}

export function jsonString(record: unknown, key: string, where: string): string {
  const value = jsonField(record, key, where);
  if (typeof value !== "string") throw new Error(`${where}: field "${key}" is not a string`);
  return value;
}

// Follows Python's csv module, which the upstream loaders use: a quote opens a quoted field only
// at its start, and text after the closing quote joins the field instead of failing the parse.
const CSV_FIELD = /(?:"((?:[^"]|"")*)"([^,\r\n]*)|([^,\r\n]*))(,|\r?\n|$)/y;

export function parseCsv(text: string): string[][] {
  const body = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  const row: string[] = [];
  for (CSV_FIELD.lastIndex = 0; CSV_FIELD.lastIndex < body.length;) {
    const offset = CSV_FIELD.lastIndex;
    const match = CSV_FIELD.exec(body);
    if (match === null) throw new Error(`malformed CSV at offset ${offset}`);
    const [, quoted, rest = "", plain = "", end] = match;
    row.push(quoted === undefined ? plain : quoted.replaceAll('""', '"') + rest);
    if (end !== ",") rows.push(row.splice(0));
  }
  if (row.length > 0) rows.push([...row, ""]);
  return rows;
}

export type CsvRow<C extends string> = (column: C) => string;

// Some upstream headers carry a byte-order mark inside the first quoted cell, past the file start.
export function csvRows<C extends string>(
  text: string,
  columns: readonly C[],
  source: string,
): readonly CsvRow<C>[] {
  const [header = [], ...rows] = parseCsv(text);
  const names = header.map((cell) => cell.replace(/^﻿/, "").trim());
  const index = new Map<C, number>();
  for (const column of columns) {
    const at = names.indexOf(column);
    if (at < 0) throw new Error(`${source}: missing CSV column "${column}"`);
    index.set(column, at);
  }
  return rows.map((cells) => (column: C) => cells[index.get(column) ?? -1] ?? "");
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function quoteLiteral(text: string): string {
  return `'${text.replaceAll("'", "''")}'`;
}

export async function globFiles(root: string, pattern: string): Promise<string[]> {
  const hits = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root }));
  return hits.sort().map((hit) => path.join(root, hit));
}

// psql 17.6+ refuses every meta-command between \restrict KEY and \unrestrict KEY. A FileSink
// never truncates, so the script is written fresh and renamed over any older copy.
export async function openScript(file: string): Promise<{
  readonly write: (text: string) => Promise<void>;
  readonly end: () => Promise<GatedScript>;
}> {
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
  const tmp = `${file}.partial`;
  await mkdir(path.dirname(file), { recursive: true });
  await rm(tmp, { force: true });
  const sink = Bun.file(tmp).writer();
  await sink.write(`\\restrict ${key}\n`);
  return {
    write: async (text) => {
      await sink.write(text);
    },
    end: async () => {
      await sink.write(`\\unrestrict ${key}\n`);
      await sink.end();
      await rename(tmp, file);
      return { [GATED]: true, file };
    },
  };
}

export async function writeScript(
  file: string,
  statements: readonly string[],
): Promise<GatedScript> {
  const script = await openScript(file);
  await script.write(statements.map((statement) => `${statement}\n`).join(""));
  return script.end();
}

const COPY_NAME = /^[a-z][a-z0-9_]{0,62}$/;
const COPY_PATH_UNSAFE = /[\n\r\\'"]/;

export type CsvLayout = "header" | "backslash_escaped";

async function headerColumns(csvFile: string): Promise<string[]> {
  const head = await Bun.file(csvFile)
    .slice(0, 1 << 16)
    .text();
  const [columns] = parseCsv(head.slice(0, head.indexOf("\n")));
  if (columns === undefined) throw new Error(`${csvFile}: no header line`);
  return columns;
}

// A \copy script cannot run under \restrict, so every value in a line must be inert to psql's
// meta-command parser; columns are null for headerless, backslash-escaped CSV.
export function copyCommand(csv: string, columns: readonly string[] | null): string {
  const table = path.basename(csv, ".csv").toLowerCase();
  const bad = [table, ...(columns ?? [])].find((name) => !COPY_NAME.test(name));
  if (bad !== undefined) {
    throw new Error(`unsafe \\copy name ${JSON.stringify(bad)} from ${JSON.stringify(csv)}`);
  }
  if (!path.isAbsolute(csv) || COPY_PATH_UNSAFE.test(csv)) {
    throw new Error(`unsafe \\copy path ${JSON.stringify(csv)}`);
  }
  const list = columns === null ? "" : ` (${columns.map(quoteIdent).join(", ")})`;
  const options = columns === null ? "ESCAPE '\\'" : "HEADER true";
  return `\\copy ${quoteIdent(table)}${list} FROM ${quoteLiteral(csv)} WITH (FORMAT csv, ${options})`;
}

// psql's \copy reads the files client-side, so the loader needs no server file access.
export async function copyScript(
  file: string,
  csvDir: string,
  layout: CsvLayout,
): Promise<GatedScript> {
  const lines: string[] = [];
  for (const csv of await globFiles(csvDir, "*.csv")) {
    const columns = layout === "header" ? await headerColumns(csv) : null;
    lines.push(`${copyCommand(path.resolve(csv), columns)}\n`);
  }
  await Bun.write(file, lines.join(""));
  return { [GATED]: true, file };
}

// Builds into a temporary path and renames it into place, so a crashed run never leaves a
// partial download or extraction that a later run would trust.
export async function cached(
  dest: string,
  produce: (tmp: string) => Promise<void>,
): Promise<string> {
  if (existsSync(dest)) return dest;
  const tmp = `${dest}.partial`;
  await rm(tmp, { recursive: true, force: true });
  await mkdir(path.dirname(dest), { recursive: true });
  await produce(tmp);
  await rename(tmp, dest);
  return dest;
}

export interface PinnedUrl {
  readonly url: string;
  readonly sha256: string | null;
}

async function fileSha256(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

// Hashes the cached file on every use, so a file an operator placed by hand is checked too.
export async function fetchPinned(
  context: IngestContext,
  pin: PinnedUrl,
  dest: string,
): Promise<string> {
  const file = await cached(dest, async (tmp) => {
    try {
      await context.download(pin.url, tmp);
    } catch (cause) {
      throw new Error(`download ${pin.url} failed; place the file at ${dest} instead`, { cause });
    }
  });
  const actual = await fileSha256(file);
  if (pin.sha256 === null) {
    throw new Error(
      `${file}: no SHA-256 is pinned for ${pin.url}; check the file, then set sha256: "${actual}" in its PinnedUrl under src/corpus`,
    );
  }
  if (actual !== pin.sha256) {
    throw new Error(
      `${file}: SHA-256 mismatch for ${pin.url}: expected ${pin.sha256}, actual ${actual}`,
    );
  }
  return file;
}

export async function runChecked(context: IngestContext, spec: ProcessSpec): Promise<void> {
  const outcome = await context.run(spec);
  if (!outcome.ok) throw new Error(`${spec.argv.join(" ")} failed: ${outcome.error}`);
}

class TaskDecodeError extends Error {
  override readonly name = "TaskDecodeError";
}

const TASK_KEYS = [
  "id",
  "track",
  "dbId",
  "dialect",
  "question",
  "evidence",
  "goldSql",
  "baselineSql",
  "difficulty",
  "featureTags",
  "efficiencyEligible",
  "profiles",
  "source",
] as const;

function encodeTask(task: T.TaskSpec): string {
  const { repo, path: file, id } = task.source;
  const ordered = TASK_KEYS.map(
    (key) => [key, key === "source" ? { repo, path: file, id } : task[key]] as const,
  );
  return JSON.stringify(Object.fromEntries(ordered));
}

function isRecord(raw: unknown): raw is object {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function get(record: object, key: string): unknown {
  return Reflect.get(record, key);
}

function text(raw: unknown, field: string): string {
  if (typeof raw !== "string") throw new TaskDecodeError(`field "${field}": expected a string`);
  return raw;
}

function oneOf<K extends string>(raw: unknown, field: string, choices: Choices<K>): K {
  const hit = keysOf(choices).find((key) => key === raw);
  if (hit !== undefined) return hit;
  throw new TaskDecodeError(`field "${field}": expected one of ${keysOf(choices).join("|")}`);
}

function listOf<V>(raw: unknown, field: string, item: (raw: unknown, field: string) => V): V[] {
  if (!Array.isArray(raw)) throw new TaskDecodeError(`field "${field}": expected a list`);
  return raw.map((entry: unknown) => item(entry, field));
}

function branded<B extends string>(raw: unknown, field: string, guard: (s: string) => s is B): B {
  const value = text(raw, field);
  if (!guard(value)) throw new TaskDecodeError(`field "${field}": invalid id ${value}`);
  return value;
}

function decodeSource(raw: unknown): T.TaskSource {
  if (!isRecord(raw)) throw new TaskDecodeError('field "source": expected an object');
  const field = (key: string): string => text(get(raw, key), `source.${key}`);
  return { repo: field("repo"), path: field("path"), id: field("id") };
}

function decodeTask(raw: unknown): T.TaskSpec {
  if (!isRecord(raw)) throw new TaskDecodeError("expected a JSON object");
  const extra = Object.keys(raw).find((key) => !TASK_KEYS.some((known) => known === key));
  if (extra !== undefined) throw new TaskDecodeError(`field "${extra}": unexpected field`);
  const nullable = (key: string): string | null => {
    const value = get(raw, key);
    return value === null ? null : text(value, key);
  };
  const efficiencyEligible = get(raw, "efficiencyEligible");
  if (typeof efficiencyEligible !== "boolean") {
    throw new TaskDecodeError('field "efficiencyEligible": expected a boolean');
  }
  const gold = listOf(get(raw, "goldSql"), "goldSql", text);
  if (gold.length === 0) throw new TaskDecodeError('field "goldSql": expected at least one SQL');
  return {
    id: branded(get(raw, "id"), "id", isTaskId),
    track: oneOf(get(raw, "track"), "track", TRACKS),
    dbId: branded(get(raw, "dbId"), "dbId", isDbId),
    dialect: oneOf(get(raw, "dialect"), "dialect", DIALECTS),
    question: text(get(raw, "question"), "question"),
    evidence: nullable("evidence"),
    goldSql: nonEmpty(gold, "goldSql"),
    baselineSql: nullable("baselineSql"),
    difficulty: oneOf(get(raw, "difficulty"), "difficulty", DIFFICULTIES),
    featureTags: listOf(get(raw, "featureTags"), "featureTags", (v, f) =>
      oneOf(v, f, FEATURE_TAGS),
    ),
    efficiencyEligible,
    profiles: listOf(get(raw, "profiles"), "profiles", (v, f) => oneOf(v, f, PROFILES)),
    source: decodeSource(get(raw, "source")),
  };
}

export function sha256Hex(data: string): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export async function writeTaskManifest(
  file: string,
  tasks: readonly T.TaskSpec[],
): Promise<T.TaskManifest> {
  const sorted = [...tasks].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
  const body = sorted.map((task) => `${encodeTask(task)}\n`).join("");
  await mkdir(path.dirname(file), { recursive: true });
  await Bun.write(file, body);
  return { digestSha256: sha256Hex(body), tasks: sorted };
}

export async function readTaskManifest(file: string): Promise<T.Result<T.TaskManifest, string>> {
  const body = await Bun.file(file).text();
  const tasks: T.TaskSpec[] = [];
  const seen = new Set<string>();
  const lines = body.split("\n");
  for (const [index, line] of lines.entries()) {
    if (line === "" && index === lines.length - 1) continue;
    try {
      const task = decodeTask(JSON.parse(line));
      if (seen.has(task.id)) throw new TaskDecodeError(`field "id": duplicate task ${task.id}`);
      seen.add(task.id);
      tasks.push(task);
    } catch (error) {
      if (!(error instanceof TaskDecodeError || error instanceof SyntaxError)) throw error;
      return { ok: false, error: `${file}:${index + 1}: ${error.message}` };
    }
  }
  return { ok: true, value: { digestSha256: sha256Hex(body), tasks } };
}
