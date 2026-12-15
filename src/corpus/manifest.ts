import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { type DbId, isDbId, isTaskId, type TaskId } from "../types/ids.ts";
import type { Result } from "../types/result.ts";
import type { SqlFeatureTag } from "../types/sql-ast.ts";
import type { Difficulty, TaskManifest, TaskSource, TaskSpec, TrackId } from "../types/task.ts";
import type { FetchFn } from "../types/ports.ts";
import { encodeTaskManifest } from "../types/artifacts/tasks.ts";

export type Downloader = (url: string, destPath: string) => Promise<void>;

// The timeout covers the headers and the whole body, so a stalled mirror cannot hang prepare.
export function createDownloader(fetch: FetchFn, timeoutMs: number): Downloader {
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

export type ProcessRunner = (spec: ProcessSpec) => Promise<Result<void, string>>;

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
  readonly id: TaskId;
  readonly track: TrackId;
  readonly dbId: DbId;
  readonly question: string;
  readonly evidence: string | null;
  readonly goldSql: readonly [string, ...string[]];
  readonly baselineSql: string | null;
  readonly difficulty: Difficulty | null;
  readonly efficiency: Efficiency;
  readonly requiredTag: SqlFeatureTag | null;
  readonly referenceRows: readonly (readonly string[])[] | null;
  readonly source: TaskSource;
}

const GATED = Symbol("gated script");
// Only openScript and copyScript can build this, so a raw corpus path cannot reach host psql.
export type GatedScript = { readonly [GATED]: true; readonly file: string };
export type DatabasePlan = { readonly dbId: DbId; readonly scripts: readonly GatedScript[] };
export type Quarantine = { readonly id: string; readonly reason: string };

export interface TrackIngest {
  readonly databases: readonly DatabasePlan[];
  readonly tasks: readonly TaskDraft[];
  readonly quarantined: readonly Quarantine[];
  readonly notes: readonly string[];
}

export function brandTaskId(raw: string): TaskId {
  if (!isTaskId(raw)) throw new Error(`invalid task id ${JSON.stringify(raw)}`);
  return raw;
}

export function brandDbId(raw: string): DbId {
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
  readonly sha256: string;
}

async function fileSha256(file: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(file).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

async function checkPin(file: string, pin: PinnedUrl): Promise<void> {
  const actual = await fileSha256(file);
  if (actual !== pin.sha256) {
    throw new Error(
      `${file}: SHA-256 mismatch for ${pin.url}: expected ${pin.sha256}, actual ${actual}`,
    );
  }
}

// Hashes a download before it takes its final name, so a bad one is never kept, and hashes the
// cached file on every later use, so a file an operator placed by hand is checked too.
export async function fetchPinned(
  context: IngestContext,
  pin: PinnedUrl,
  dest: string,
): Promise<string> {
  if (existsSync(dest)) {
    await checkPin(dest, pin);
    return dest;
  }
  return cached(dest, async (tmp) => {
    try {
      await context.download(pin.url, tmp);
    } catch (cause) {
      throw new Error(`download ${pin.url} failed; place the file at ${dest} instead`, { cause });
    }
    await checkPin(tmp, pin);
  });
}

export async function runChecked(context: IngestContext, spec: ProcessSpec): Promise<void> {
  const outcome = await context.run(spec);
  if (!outcome.ok) throw new Error(`${spec.argv.join(" ")} failed: ${outcome.error}`);
}

export function sha256Hex(data: string): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

export async function writeTaskManifest(
  file: string,
  tasks: readonly TaskSpec[],
): Promise<TaskManifest> {
  const { body, manifest } = encodeTaskManifest(tasks);
  await mkdir(path.dirname(file), { recursive: true });
  await Bun.write(file, body);
  return manifest;
}
