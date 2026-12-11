import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Difficulty } from "../types.ts";
import {
  brandDbId,
  brandTaskId,
  cached,
  csvRows,
  type DatabasePlan,
  globFiles,
  type IngestContext,
  jsonField,
  jsonString,
  type Quarantine,
  quoteIdent,
  quoteLiteral,
  runChecked,
  type TaskDraft,
  type TrackIngest,
  writeScript,
} from "./manifest.ts";
import { CODE, type LexState, readFlexPairs, scanSql } from "./verify-datasets.ts";

const MINIDEV_ZIP_URL = "https://bird-bench.oss-cn-beijing.aliyuncs.com/minidev.zip";
const UNZIP_TIMEOUT_MS = 30 * 60_000;
const IBM_REPO = "IBM/text2sql-eval-toolkit";
const IBM_TASKS = "data/benchmarks/bird_mini_dev_postgres.json";
const IBM_SCHEMA = "data/benchmarks/bird_mini_dev_postgres-schema.json";
const NOISE_DIR = "niklaswretblad/the-effects-of-noise-in-text-to-SQL";
// Noise-study codes: 3 is incorrect gold SQL, 6 is a question the database cannot answer.
const WRONG_GOLD_CODES = ["3", "6"];
const DIFFICULTY: ReadonlyMap<string, Difficulty> = new Map([
  ["simple", "simple"],
  ["moderate", "moderate"],
  ["challenging", "hard"],
]);

async function* fileLines(file: string): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let carry = "";
  for await (const chunk of Bun.file(file).stream()) {
    const parts = (carry + decoder.decode(chunk, { stream: true })).split("\n");
    carry = parts.pop() ?? "";
    yield* parts;
  }
  const last = carry + decoder.decode();
  if (last !== "") yield last;
}

// The loader runs as its own role, so the dump author's ownership and grants cannot apply.
const OWNERSHIP = /^(?:GRANT|REVOKE|ALTER DEFAULT PRIVILEGES)\b|\bOWNER TO\b/i;
const COPY_FROM_STDIN = /^COPY\b[\s\S]*\bFROM\s+stdin;$/i;

type Route<D> = D | "all";
type DumpState<D> = { lex: LexState; pending: string[]; copying: Route<D> | null };

function routeLine<D>(
  state: DumpState<D>,
  line: string,
  classify: (statement: string) => Route<D>,
): { readonly route: Route<D>; readonly text: string } | null {
  if (state.copying !== null) {
    const route = state.copying;
    if (line === "\\.") state.copying = null;
    return { route, text: `${line}\n` };
  }
  const blank = line.trim() === "" || line.startsWith("--") || line.startsWith("\\");
  if (state.pending.length === 0 && blank) return null;
  state.pending.push(line);
  const scan = scanSql(line, state.lex);
  state.lex = scan.state;
  if (state.lex.kind !== "code" || scan.ends.length === 0) return null;
  const statement = state.pending.splice(0).join("\n");
  if (OWNERSHIP.test(statement)) return null;
  const route = classify(statement);
  if (COPY_FROM_STDIN.test(statement.trimEnd())) state.copying = route;
  return { route, text: `${statement}\n` };
}

// Streams a plain-format pg_dump into one file per route; "all" statements (session settings)
// go to every file. psql meta-commands, comments and ownership statements are dropped.
export async function splitPgDump<D>(
  dumpFile: string,
  outputs: ReadonlyMap<D, string>,
  classify: (statement: string) => Route<D>,
): Promise<void> {
  const sinks = [...outputs].map(([route, file]) => [route, Bun.file(file).writer()] as const);
  const state: DumpState<D> = { lex: CODE, pending: [], copying: null };
  for await (const line of fileLines(dumpFile)) {
    const out = routeLine(state, line, classify);
    if (out === null) continue;
    for (const [target, sink] of sinks) {
      if (out.route === "all" || out.route === target) await sink.write(out.text);
    }
  }
  for (const [, sink] of sinks) await sink.end();
  if (state.pending.length > 0 || state.copying !== null) {
    throw new Error(`${dumpFile}: dump ends inside a statement or COPY block`);
  }
}

const PUBLIC_RELATION = /\bpublic\.(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))/g;

function publicRelations(statement: string): string[] {
  return [...statement.matchAll(PUBLIC_RELATION)].map(
    (match) => match[1]?.replaceAll('""', '"') ?? (match[2] ?? "").toLowerCase(),
  );
}

// BIRD_dev.sql puts all 75 tables in one public schema; table names are unique across the 11
// databases, and a sequence such as cards_id_seq belongs to its longest table-name prefix.
export function birdDumpRoute(
  owners: ReadonlyMap<string, string>,
): (statement: string) => Route<string> {
  const byLength = [...owners.keys()].sort((a, b) => b.length - a.length);
  return (statement) => {
    const names = publicRelations(statement);
    if (names.length === 0) return "all";
    const exact = [...new Set(names.flatMap((name) => owners.get(name) ?? []))];
    if (exact.length > 1)
      throw new Error(`statement spans BIRD databases: ${statement.slice(0, 200)}`);
    const prefix = byLength.find((table) => names.some((name) => name.startsWith(`${table}_`)));
    const owner = exact[0] ?? (prefix === undefined ? undefined : owners.get(prefix));
    if (owner === undefined) throw new Error(`no BIRD database owns: ${statement.slice(0, 200)}`);
    return owner;
  };
}

type BirdSchema = ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;

async function readBirdSchema(corpusDir: string): Promise<BirdSchema> {
  const file = path.join(corpusDir, IBM_REPO, IBM_SCHEMA);
  const raw: unknown = await Bun.file(file).json();
  if (typeof raw !== "object" || raw === null) throw new Error(`${file}: expected an object`);
  return new Map(
    Object.keys(raw).map((database) => {
      const tables = jsonField(jsonField(raw, database, file), "tables", file);
      if (typeof tables !== "object" || tables === null) throw new Error(`${file}: bad tables`);
      const entries = Object.entries(tables).map(([table, spec]: [string, unknown]) => {
        const columns = jsonField(spec, "columns", file);
        if (!Array.isArray(columns)) throw new Error(`${file}: ${table} has no column list`);
        return [table, columns.map((column: unknown) => jsonString(column, "name", file))] as const;
      });
      return [database, new Map(entries)] as const;
    }),
  );
}

// Timescale's loader ran COMMENT ON after its CSV loop, so only the last column got a comment.
export function birdColumnComments(
  csvText: string,
  table: string,
  columns: readonly string[],
): { readonly statements: string[]; readonly unmatched: string[] } {
  const header = [
    "original_column_name",
    "column_name",
    "column_description",
    "value_description",
  ] as const;
  const statements: string[] = [];
  const unmatched: string[] = [];
  for (const row of csvRows(csvText, header, `${table}.csv`)) {
    const wanted = row("original_column_name").trim();
    const lower = wanted.toLowerCase();
    const column =
      columns.find((name) => name === wanted) ??
      columns.find((name) => name.toLowerCase() === lower);
    const description = row("column_description").trim() || row("column_name").trim();
    const values = row("value_description").trim();
    const comment = values === "" ? description : `${description}. ${values}`;
    if (column === undefined) unmatched.push(`${table}.${wanted}`);
    if (column === undefined || comment === "") continue;
    const target = `public.${quoteIdent(table)}.${quoteIdent(column)}`;
    statements.push(`COMMENT ON COLUMN ${target} IS ${quoteLiteral(comment)};`);
  }
  return { statements, unmatched };
}

async function readJsonList(file: string): Promise<unknown[]> {
  const raw: unknown = await Bun.file(file).json();
  if (!Array.isArray(raw)) throw new Error(`${file}: expected a JSON list`);
  const items: unknown[] = raw;
  return items;
}

const normalized = (sql: string): string =>
  sql
    .replace(/\s+/g, " ")
    .replace(/[\s;]+$/, "")
    .trim()
    .toLowerCase();

type NoiseFix = { readonly question: string | null; readonly sql: string | null };

async function noiseFixes(corpusDir: string): Promise<ReadonlyMap<number, NoiseFix>> {
  const dir = path.join(corpusDir, NOISE_DIR, "datasets");
  const read = async (name: string, key: "question" | "SQL"): Promise<Map<number, string>> => {
    const items = await readJsonList(path.join(dir, name));
    return new Map(
      items.map((item) => [
        Number(jsonField(item, "question_id", name)),
        jsonString(item, key, name),
      ]),
    );
  };
  const [questions, fixedQuestions, sql, fixedSql] = await Promise.all([
    read("financial.json", "question"),
    read("financial_corrected.json", "question"),
    read("financial.json", "SQL"),
    read("financial_corrected_sql.json", "SQL"),
  ]);
  const changed = (fixed: string | undefined, before: string | undefined): string | null =>
    fixed !== undefined && normalized(fixed) !== normalized(before ?? "") ? fixed : null;
  return new Map(
    [...questions.keys()].map((id) => [
      id,
      {
        question: changed(fixedQuestions.get(id), questions.get(id)),
        sql: changed(fixedSql.get(id), sql.get(id)),
      },
    ]),
  );
}

async function wrongGold(corpusDir: string): Promise<Map<number, string>> {
  const dir = path.join(corpusDir, NOISE_DIR, "annotations");
  const flagged = new Map<number, string>();
  const sources = [
    ["financial_annotations.csv", "Question ID", "Error Category"],
    ["sampled_annotations.csv", "question_id", "Annotation"],
  ] as const;
  for (const [name, idColumn, codeColumn] of sources) {
    const file = path.join(dir, name);
    for (const row of csvRows(await Bun.file(file).text(), [idColumn, codeColumn], file)) {
      const codes = row(codeColumn)
        .split(",")
        .map((code) => code.trim());
      const hit = WRONG_GOLD_CODES.find((code) => codes.includes(code));
      if (hit !== undefined) flagged.set(Number(row(idColumn)), `noise_study:category_${hit}`);
    }
  }
  // A FLEX false negative is a prediction the experts accept whose result differs from gold's.
  for (const pair of await readFlexPairs(corpusDir)) {
    if (!pair.executionMatch && pair.verdict === "correct") {
      flagged.set(pair.birdQuestionId, "flex:gold_disagrees_with_expert_approved_answer");
    }
  }
  return flagged;
}

function birdDraft(item: unknown, fix: NoiseFix | undefined): TaskDraft {
  const field = (key: string): string => jsonString(item, key, IBM_TASKS);
  const questionId = String(jsonField(item, "question_id", IBM_TASKS));
  const ibmSql = field("SQL");
  const fixedSql = fix?.sql ?? null;
  const evidence = field("evidence").trim();
  const keepIbm = fixedSql === null || normalized(fixedSql) === normalized(ibmSql);
  return {
    id: brandTaskId(`bird:${questionId}`),
    track: "dirty_schema",
    dbId: brandDbId(`bird_${field("db_id")}`),
    question: fix?.question ?? field("question"),
    evidence: evidence === "" ? null : evidence,
    goldSql: [keepIbm ? ibmSql : fixedSql],
    baselineSql: null,
    difficulty: DIFFICULTY.get(field("difficulty")) ?? null,
    efficiency: "large_tables",
    requiredTag: null,
    referenceRows: null,
    source: { repo: IBM_REPO, path: IBM_TASKS, id: questionId },
  };
}

// A flagged task survives only when the noise study fixed its SQL or its question. The SQL fixes
// are SQLite SQL, so prepare's execution gate quarantines the ones PostgreSQL rejects.
export async function birdTasks(
  corpusDir: string,
): Promise<{ readonly tasks: TaskDraft[]; readonly quarantined: Quarantine[] }> {
  const items = await readJsonList(path.join(corpusDir, IBM_REPO, IBM_TASKS));
  const fixes = await noiseFixes(corpusDir);
  const flagged = await wrongGold(corpusDir);
  const tasks: TaskDraft[] = [];
  const quarantined: Quarantine[] = [];
  for (const item of items) {
    const questionId = Number(jsonField(item, "question_id", IBM_TASKS));
    const fix = fixes.get(questionId);
    const reason = flagged.get(questionId);
    const unfixable =
      (fix?.sql ?? fix?.question ?? null) === null || reason === "noise_study:category_6";
    if (reason !== undefined && unfixable) {
      quarantined.push({ id: brandTaskId(`bird:${questionId}`), reason });
    } else {
      tasks.push(birdDraft(item, fix));
    }
  }
  return { tasks, quarantined };
}

async function extractMinidev(context: IngestContext): Promise<string> {
  const dir = path.join(context.cacheDir, "bird");
  const zip = await cached(path.join(dir, "minidev.zip"), (tmp) =>
    context.download(MINIDEV_ZIP_URL, tmp),
  );
  const members = ["*/MINIDEV_postgresql/BIRD_dev.sql", "*/database_description/*"];
  return cached(path.join(dir, "minidev"), (tmp) =>
    runChecked(context, {
      argv: ["unzip", "-q", "-o", zip, ...members, "-d", tmp],
      cwd: dir,
      timeoutMs: UNZIP_TIMEOUT_MS,
    }),
  );
}

function decodeDescription(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes);
  return text.includes("�") ? new TextDecoder("windows-1252").decode(bytes) : text;
}

async function commentScript(
  extracted: string,
  database: string,
  tables: ReadonlyMap<string, readonly string[]>,
): Promise<{ readonly statements: string[]; readonly unmatched: string[] }> {
  const pattern = `**/dev_databases/${database}/database_description/*.csv`;
  const statements: string[] = [];
  const unmatched: string[] = [];
  for (const file of await globFiles(extracted, pattern)) {
    const table = path.basename(file, ".csv").toLowerCase();
    const columns = tables.get(table);
    if (columns === undefined) {
      unmatched.push(`${database}.${table}`);
      continue;
    }
    const text = decodeDescription(await Bun.file(file).bytes());
    const result = birdColumnComments(text, table, columns);
    statements.push(...result.statements);
    unmatched.push(...result.unmatched.map((name) => `${database}.${name}`));
  }
  return { statements, unmatched };
}

async function splitBirdDump(
  extracted: string,
  cacheDir: string,
  schema: BirdSchema,
): Promise<string> {
  const [dump] = await globFiles(extracted, "**/MINIDEV_postgresql/BIRD_dev.sql");
  if (dump === undefined) throw new Error(`${extracted}: minidev.zip held no BIRD_dev.sql`);
  const owners = new Map(
    [...schema].flatMap(([db, tables]) => [...tables.keys()].map((table) => [table, db] as const)),
  );
  return cached(path.join(cacheDir, "bird", "split"), async (tmp) => {
    await mkdir(tmp, { recursive: true });
    const created = new Set<string>();
    const route = birdDumpRoute(owners);
    const outputs = new Map(
      [...schema.keys()].map((db) => [db, path.join(tmp, `bird_${db}.sql`)] as const),
    );
    await splitPgDump(dump, outputs, (statement) => {
      if (statement.startsWith("CREATE TABLE ")) created.add(publicRelations(statement)[0] ?? "");
      return route(statement);
    });
    const missing = [...owners.keys()].filter((table) => !created.has(table));
    if (missing.length > 0) throw new Error(`${dump} lacks tables: ${missing.join(", ")}`);
  });
}

export async function ingestBird(context: IngestContext): Promise<TrackIngest> {
  const schema = await readBirdSchema(context.corpusDir);
  const { tasks, quarantined } = await birdTasks(context.corpusDir);
  const extracted = await extractMinidev(context);
  const splitDir = await splitBirdDump(extracted, context.cacheDir, schema);
  const notes: string[] = [];
  const databases: DatabasePlan[] = [];
  for (const [database, tables] of schema) {
    const comments = await commentScript(extracted, database, tables);
    notes.push(...comments.unmatched.map((name) => `bird: no column for description ${name}`));
    const file = path.join(context.cacheDir, "bird", `bird_${database}.comments.sql`);
    const commentFile = await writeScript(file, comments.statements);
    const dbId = brandDbId(`bird_${database}`);
    databases.push({ dbId, scripts: [path.join(splitDir, `${dbId}.sql`), commentFile] });
  }
  return { databases, tasks, quarantined, notes };
}
