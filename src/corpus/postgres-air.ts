import path from "node:path";
import {
  brandDbId,
  brandTaskId,
  cached,
  fetchPinned,
  type GatedScript,
  globFiles,
  type IngestContext,
  jsonField,
  jsonString,
  openScript,
  type PinnedUrl,
  quoteIdent,
  quoteLiteral,
  runChecked,
  type TaskDraft,
  type TrackIngest,
  writeScript,
} from "./manifest.ts";
import { CODE, type LexState, scanSql, stripLeadingComments } from "./verify-datasets.ts";

// The author's Google Drive copy, linked from github.com/hettie-d/postgres_air. Without
// confirm=t, Drive answers 200 with an HTML virus-scan warning instead of the zip.
const DUMP_ZIP: PinnedUrl = {
  url: "https://drive.usercontent.google.com/download?id=1C7PVxeYvLDr6n_7qjdA2k0vahv__jMEo&export=download&confirm=t",
  sha256: "f132969856e8b0599c43db21d0c5da1a5335b6af400ab8918fc38c6b8437cce5",
};
const UNZIP_TIMEOUT_MS = 20 * 60_000;
const EVAL_REPO = "timescale/text-to-sql-eval";
const DATASET_DIR = "datasets/postgres_air";
const CATALOG_FILE = "catalogs/default/postgres_air.yaml";
const DB_ID = brandDbId("postgres_air");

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
const NAME = String.raw`(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_]*)`;
const COPY_FROM_STDIN = new RegExp(
  String.raw`^COPY\s+${NAME}(?:\.${NAME})?(?:\s*\(\s*${NAME}(?:\s*,\s*${NAME})*\s*\))?\s+FROM\s+stdin$`,
  "i",
);
// pg_dump's COPY text rows hold only these escapes and no raw CR, so psql can end COPY data
// only at the lone \. line where the splitter ends it too.
const COPY_ROW = /^(?:[^\\\r]|\\[\\bfnrtvN])*$/;
const PG_DUMP_RESTRICT = /^\\(un)?restrict ([A-Za-z0-9]+)$/;
const BLANK_REST = /^[ \t\r\f\v]*$/;

export type DumpRoute<D> = D | "all";
type DumpState<D> = {
  readonly file: string;
  line: number;
  lex: LexState;
  pending: string[];
  copying: DumpRoute<D> | null;
  restrictKey: string | null;
};
type Routed<D> = { readonly route: DumpRoute<D>; readonly text: string };

function rejectAt<D>(state: DumpState<D>, reason: string): Error {
  return new Error(`${state.file}:${state.line}: ${reason}`);
}

// pg_dump 17.6+ wraps its output in \restrict KEY ... \unrestrict KEY. Each output gets its own
// pair, so the splitter drops this one and refuses every other meta-command.
function pairRestrict<D>(state: DumpState<D>, line: string): void {
  const [, un, key = ""] = PG_DUMP_RESTRICT.exec(line) ?? [];
  if (key !== "" && un === undefined && state.restrictKey === null) state.restrictKey = key;
  else if (key !== "" && un !== undefined && key === state.restrictKey) state.restrictKey = null;
  else throw rejectAt(state, `psql meta-command ${JSON.stringify(line.slice(0, 80))}`);
}

function startsCopyData<D>(state: DumpState<D>, statement: string): boolean {
  const text = stripLeadingComments(statement);
  if (!/^COPY\b/i.test(text)) return false;
  if (COPY_FROM_STDIN.test(text.trimEnd())) return true;
  throw rejectAt(state, "COPY is not of the form COPY <relation> [(<columns>)] FROM stdin");
}

function statementLine<D>(
  state: DumpState<D>,
  line: string,
  classify: (statement: string) => DumpRoute<D>,
): Routed<D> | null {
  state.pending.push(line);
  const scan = scanSql(line, state.lex);
  state.lex = scan.state;
  if (scan.hazards.length > 0) {
    throw rejectAt(state, "backslash or ambiguous quoting outside strings, comments and COPY data");
  }
  const [end] = scan.ends;
  if (end === undefined) return null;
  if (!BLANK_REST.test(line.slice(end + 1))) throw rejectAt(state, "text follows a semicolon");
  const statement = state.pending.splice(0).join("\n");
  if (OWNERSHIP.test(statement)) return null;
  const route = classify(statement);
  const body = statement.slice(0, statement.length - line.length + end);
  if (startsCopyData(state, body)) state.copying = route;
  return { route, text: `${statement}\n` };
}

function routeLine<D>(
  state: DumpState<D>,
  line: string,
  classify: (statement: string) => DumpRoute<D>,
): Routed<D> | null {
  if (line.includes("\0")) throw rejectAt(state, "NUL byte");
  const copying = state.copying;
  if (copying !== null) {
    if (line === "\\.") state.copying = null;
    else if (!COPY_ROW.test(line))
      throw rejectAt(state, "COPY data row is not in COPY text format");
    return { route: copying, text: `${line}\n` };
  }
  if (state.pending.length > 0) return statementLine(state, line, classify);
  if (line.startsWith("\\")) {
    pairRestrict(state, line);
    return null;
  }
  if (line.trim() === "" || line.startsWith("--")) return null;
  return statementLine(state, line, classify);
}

function dumpState<D>(file: string): DumpState<D> {
  return { file, line: 0, lex: CODE, pending: [], copying: null, restrictKey: null };
}

function assertDumpEnd<D>(state: DumpState<D>): void {
  if (state.pending.length > 0 || state.copying !== null || state.restrictKey !== null) {
    throw rejectAt(state, "dump ends inside a statement, COPY data or \\restrict block");
  }
}

// Streams a plain-format pg_dump into one restricted script per route; "all" statements (session
// settings) go to every file. Comments and ownership statements are dropped.
export async function splitPgDump<D>(
  dumpFile: string,
  outputs: ReadonlyMap<D, string>,
  classify: (statement: string) => DumpRoute<D>,
): Promise<Map<D, GatedScript>> {
  const sinks = await Promise.all(
    [...outputs].map(async ([route, file]) => ({ route, script: await openScript(file) })),
  );
  const state = dumpState<D>(dumpFile);
  for await (const line of fileLines(dumpFile)) {
    state.line += 1;
    const out = routeLine(state, line, classify);
    if (out === null) continue;
    for (const { route, script } of sinks) {
      if (out.route === "all" || out.route === route) await script.write(out.text);
    }
  }
  assertDumpEnd(state);
  return new Map(
    await Promise.all(sinks.map(async ({ route, script }) => [route, await script.end()] as const)),
  );
}

// A corpus SQL file reaches psql only as this \restrict copy, written after the dump gate accepts it.
export async function gateScript(source: string, dest: string): Promise<GatedScript> {
  const text = (await Bun.file(source).text()).replace(/\n$/, "");
  const state = dumpState<never>(source);
  for (const line of text.split("\n")) {
    state.line += 1;
    routeLine(state, line, () => "all");
  }
  assertDumpEnd(state);
  return writeScript(dest, [text]);
}

function describe(entry: unknown, where: string): string {
  return jsonString(entry, "description", where).replace(/\s+/g, " ").trim();
}

// The catalog is multi-document YAML: one header document, then one document per table.
export function postgresAirComments(yamlText: string): string[] {
  const documents: unknown = Bun.YAML.parse(yamlText);
  if (!Array.isArray(documents))
    throw new Error(`${CATALOG_FILE}: expected several YAML documents`);
  return documents.flatMap((doc: unknown) => {
    if (jsonField(doc, "type", CATALOG_FILE) !== "table") return [];
    const where = `${CATALOG_FILE} ${jsonString(doc, "name", CATALOG_FILE)}`;
    const table = `${quoteIdent(jsonString(doc, "schema", where))}.${quoteIdent(jsonString(doc, "name", where))}`;
    const columns = jsonField(doc, "columns", where);
    if (!Array.isArray(columns)) throw new Error(`${where}: expected a column list`);
    return [
      `COMMENT ON TABLE ${table} IS ${quoteLiteral(describe(doc, where))};`,
      ...columns.map((column: unknown) => {
        const name = quoteIdent(jsonString(column, "name", where));
        return `COMMENT ON COLUMN ${table}.${name} IS ${quoteLiteral(describe(column, where))};`;
      }),
    ];
  });
}

async function evalTasks(datasetDir: string): Promise<TaskDraft[]> {
  const files = await globFiles(path.join(datasetDir, "evals"), "*/eval.json");
  return Promise.all(
    files.map(async (file) => {
      const raw: unknown = await Bun.file(file).json();
      const dir = path.basename(path.dirname(file));
      if (jsonString(raw, "database", file) !== DB_ID)
        throw new Error(`${file}: unexpected database`);
      return {
        id: brandTaskId(`postgres_air:${dir}`),
        track: "warehouse",
        dbId: DB_ID,
        question: jsonString(raw, "question", file),
        evidence: null,
        goldSql: [jsonString(raw, "query", file)],
        baselineSql: null,
        difficulty: null,
        efficiency: "always",
        requiredTag: null,
        referenceRows: null,
        source: { repo: EVAL_REPO, path: `${DATASET_DIR}/evals/${dir}/eval.json`, id: dir },
      } satisfies TaskDraft;
    }),
  );
}

async function fetchDump(context: IngestContext, dir: string): Promise<string> {
  const extracted = await cached(path.join(dir, "extracted"), async (tmp) => {
    const zip = await fetchPinned(context, DUMP_ZIP, path.join(dir, "postgres_air_2024.sql.zip"));
    await runChecked(context, {
      argv: ["unzip", "-q", "-o", zip, "-d", tmp],
      cwd: dir,
      timeoutMs: UNZIP_TIMEOUT_MS,
    });
  });
  const dumps = await globFiles(extracted, "**/*.sql");
  const [dump, ...extra] = dumps;
  if (dump === undefined || extra.length > 0) {
    throw new Error(`${extracted}: expected one .sql dump, found ${dumps.length}`);
  }
  return dump;
}

export async function ingestPostgresAir(context: IngestContext): Promise<TrackIngest> {
  const datasetDir = path.join(context.corpusDir, EVAL_REPO, DATASET_DIR);
  const dir = path.join(context.cacheDir, "postgres_air");
  const dump = await fetchDump(context, dir);
  const load = await splitPgDump(dump, new Map([[DB_ID, path.join(dir, "load.sql")]]), () => DB_ID);
  const catalog = await Bun.file(path.join(datasetDir, CATALOG_FILE)).text();
  const comments = await writeScript(path.join(dir, "comments.sql"), postgresAirComments(catalog));
  return {
    databases: [{ dbId: DB_ID, scripts: [...load.values(), comments] }],
    tasks: await evalTasks(datasetDir),
    quarantined: [],
    notes: [],
  };
}
