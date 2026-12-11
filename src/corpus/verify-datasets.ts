import path from "node:path";
import { csvRows, jsonField, jsonString } from "./manifest.ts";

export type LexState =
  | { readonly kind: "code" }
  | { readonly kind: "quoted"; readonly close: "'" | '"'; readonly backslashes: boolean }
  | { readonly kind: "dollar"; readonly tag: string }
  | { readonly kind: "comment"; readonly depth: number };

export const CODE: LexState = { kind: "code" };

// A hazard is an offset where psql may start a meta-command that this lexer cannot rule out.
type Step = {
  readonly state: LexState;
  readonly next: number;
  readonly end: number | null;
  readonly hazard?: number;
};

const CODE_SPECIAL = /;|--|\/\*|'|"|\$|\\/g;
const COMMENT_MARK = /\/\*|\*\//g;
const BACKSLASH_OR_QUOTE = /[\\']/g;
// psql, like the server, treats every non-ASCII character as a letter in names and dollar tags.
const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;
const IDENT_CHAR = /[A-Za-z0-9_$\u0080-\uffff]/;
// PostgreSQL ends a -- comment at a carriage return as well as at a newline.
const LINE_BREAK = /[\r\n]/g;

function lineEnd(text: string, from: number): number {
  LINE_BREAK.lastIndex = from;
  return LINE_BREAK.exec(text)?.index ?? text.length;
}

function openQuote(text: string, at: number, quote: string): Step {
  const close = quote === '"' ? '"' : "'";
  const escaped = /[eE]/.test(text[at - 1] ?? "") && !IDENT_CHAR.test(text[at - 2] ?? "");
  const state: LexState = { kind: "quoted", close, backslashes: close === "'" && escaped };
  return { state, next: at + 1, end: null };
}

// After a word character psql may read `$` as part of a name or as a dollar quote after a number.
function openDollar(text: string, at: number): Step {
  if (IDENT_CHAR.test(text[at - 1] ?? ""))
    return { state: CODE, next: at + 1, end: null, hazard: at };
  DOLLAR_TAG.lastIndex = at;
  const tag = DOLLAR_TAG.exec(text);
  if (tag === null) return { state: CODE, next: at + 1, end: null };
  return { state: { kind: "dollar", tag: tag[0] }, next: at + tag[0].length, end: null };
}

function stepCode(text: string, from: number): Step {
  CODE_SPECIAL.lastIndex = from;
  const hit = CODE_SPECIAL.exec(text);
  if (hit === null) return { state: CODE, next: text.length, end: null };
  const at = hit.index;
  switch (hit[0]) {
    case ";":
      return { state: CODE, next: at + 1, end: at };
    case "--":
      return { state: CODE, next: lineEnd(text, at), end: null };
    case "/*":
      return { state: { kind: "comment", depth: 1 }, next: at + 2, end: null };
    case "$":
      return openDollar(text, at);
    case "\\":
      return { state: CODE, next: at + 1, end: null, hazard: at };
    default:
      return openQuote(text, at, hit[0]);
  }
}

function stepQuoted(text: string, from: number, state: LexState & { kind: "quoted" }): Step {
  BACKSLASH_OR_QUOTE.lastIndex = from;
  const at = state.backslashes
    ? (BACKSLASH_OR_QUOTE.exec(text)?.index ?? -1)
    : text.indexOf(state.close, from);
  if (at < 0) return { state, next: text.length, end: null };
  const backslash = text[at] === "\\";
  // Whether \' closes a string depends on standard_conforming_strings, which a dump can change.
  const ambiguous =
    state.close === "'" && (backslash ? text[at + 1] === "'" : text[at - 1] === "\\");
  const hazard = ambiguous ? { hazard: at } : {};
  if (backslash || text[at + 1] === state.close)
    return { state, next: at + 2, end: null, ...hazard };
  return { state: CODE, next: at + 1, end: null, ...hazard };
}

function stepComment(text: string, from: number, depth: number): Step {
  COMMENT_MARK.lastIndex = from;
  const hit = COMMENT_MARK.exec(text);
  if (hit === null) return { state: { kind: "comment", depth }, next: text.length, end: null };
  const nextDepth = hit[0] === "/*" ? depth + 1 : depth - 1;
  const state: LexState = nextDepth === 0 ? CODE : { kind: "comment", depth: nextDepth };
  return { state, next: hit.index + 2, end: null };
}

function step(text: string, from: number, state: LexState): Step {
  switch (state.kind) {
    case "code":
      return stepCode(text, from);
    case "quoted":
      return stepQuoted(text, from, state);
    case "dollar": {
      const at = text.indexOf(state.tag, from);
      if (at < 0) return { state, next: text.length, end: null };
      return { state: CODE, next: at + state.tag.length, end: null };
    }
    case "comment":
      return stepComment(text, from, state.depth);
  }
}

// Reports the offset of every top-level semicolon and hazard, skipping strings, comments and
// dollar quotes.
export function scanSql(
  text: string,
  start: LexState,
): { state: LexState; ends: number[]; hazards: number[] } {
  let state = start;
  const ends: number[] = [];
  const hazards: number[] = [];
  for (let i = 0; i < text.length;) {
    const next = step(text, i, state);
    if (next.end !== null) ends.push(next.end);
    if (next.hazard !== undefined) hazards.push(next.hazard);
    state = next.state;
    i = next.next;
  }
  return { state, ends, hazards };
}

function afterBlockComment(sql: string): string {
  let state: LexState = { kind: "comment", depth: 1 };
  let i = 2;
  while (state.kind === "comment" && i < sql.length) {
    const next = stepComment(sql, i, state.depth);
    state = next.state;
    i = next.next;
  }
  return sql.slice(i);
}

export function stripLeadingComments(sql: string): string {
  let rest = sql.trimStart();
  while (rest.startsWith("--") || rest.startsWith("/*")) {
    rest = (
      rest.startsWith("--") ? rest.slice(lineEnd(rest, 0)) : afterBlockComment(rest)
    ).trimStart();
  }
  return rest;
}

export function splitSqlStatements(text: string): string[] {
  const statements: string[] = [];
  let from = 0;
  for (const end of [...scanSql(text, CODE).ends, text.length]) {
    const statement = stripLeadingComments(text.slice(from, end)).trimEnd();
    if (statement !== "") statements.push(statement);
    from = end + 1;
  }
  return statements;
}

function singleStatement(sql: string, what: string): string {
  const statements = splitSqlStatements(sql);
  const [only] = statements;
  if (only === undefined || statements.length > 1) {
    throw new Error(`${what}: expected one SQL statement, found ${statements.length}`);
  }
  return only;
}

const FLEX_DIR = "HeegyuKim/FLEX/results/agreement";
const SQLEQ_PAIRS_DIR = "datadog-labs/sqleq/tests/pairs";
const PARSEVAL_CSV = "sfu-db/ParSEval/example/postgres/GPT-5.4 (1).csv";

type ExpertVerdict = "correct" | "incorrect" | "split";

// executionMatch is BIRD's own EX verdict; verdict is the three-expert consensus on predictedSql.
export interface FlexPair {
  readonly birdQuestionId: number;
  readonly birdDb: string;
  readonly question: string;
  readonly evidence: string;
  readonly goldSql: string;
  readonly predictedSql: string;
  readonly executionMatch: boolean;
  readonly verdict: ExpertVerdict;
}

type EquivalenceTruth = "equivalent" | "not-equivalent";
type ParameterBinding = "index" | "gather" | "gather-generated";

export interface SqleqPair {
  readonly file: string;
  readonly truth: EquivalenceTruth;
  readonly binding: ParameterBinding;
  readonly setup: readonly string[];
  readonly q1: string;
  readonly q2: string;
}

export interface ParsevalPair {
  readonly database: string;
  readonly valId: string;
  readonly originalSql: string;
  readonly rewrittenSql: string;
  readonly equivalent: boolean;
  readonly speedup: number;
}

const VERDICTS: ReadonlyMap<string, ExpertVerdict> = new Map([
  ["1", "correct"],
  ["0", "incorrect"],
  ["0.5", "split"],
]);

function verdictOf(raw: string, where: string): ExpertVerdict {
  const verdict = VERDICTS.get(raw);
  if (verdict === undefined) throw new Error(`${where}: unknown expert consensus ${raw}`);
  return verdict;
}

function flexPair(line: string, where: string, consensus: string): FlexPair {
  const record: unknown = JSON.parse(line);
  const index = jsonField(record, "index", where);
  const ex = jsonField(record, "ex", where);
  if (typeof index !== "number" || (ex !== 0 && ex !== 1)) {
    throw new Error(`${where}: expected a numeric index and ex of 0 or 1`);
  }
  const birdDb = /^Database: (\S+)/.exec(jsonString(record, "schema", where))?.[1];
  if (birdDb === undefined) throw new Error(`${where}: schema does not name its database`);
  return {
    birdQuestionId: index,
    birdDb,
    question: jsonString(record, "question", where),
    evidence: jsonString(record, "hint", where),
    goldSql: jsonString(record, "gt_sql", where),
    predictedSql: jsonString(record, "pred_sql", where),
    executionMatch: ex === 1,
    verdict: verdictOf(consensus, where),
  };
}

// Checked against the judge files: FP_consensus labels fn.jsonl rows (all EX matches) and
// FN_consensus labels fp.jsonl rows (all EX mismatches), row by row.
export async function readFlexPairs(corpusDir: string): Promise<FlexPair[]> {
  const dir = path.join(corpusDir, FLEX_DIR);
  const csvFile = path.join(dir, "experts_agreement_200.csv");
  const columns = ["FP_consensus", "FN_consensus"] as const;
  const labels = csvRows(await Bun.file(csvFile).text(), columns, csvFile);
  const pairs: FlexPair[] = [];
  for (const [file, column] of [
    ["fn.jsonl", "FP_consensus"],
    ["fp.jsonl", "FN_consensus"],
  ] as const) {
    const lines = (await Bun.file(path.join(dir, file)).text()).split("\n").filter(Boolean);
    if (lines.length !== labels.length) {
      throw new Error(`${file} has ${lines.length} rows but ${csvFile} has ${labels.length}`);
    }
    lines.forEach((line, i) => {
      pairs.push(flexPair(line, `${file}:${i + 1}`, labels[i]?.(column) ?? ""));
    });
  }
  return pairs;
}

const TRUTHS: ReadonlyMap<string, EquivalenceTruth> = new Map([
  ["equivalent", "equivalent"],
  ["not-equivalent", "not-equivalent"],
]);
const BINDINGS: ReadonlyMap<string, ParameterBinding> = new Map([
  ["index", "index"],
  ["gather", "gather"],
  ["gather-generated", "gather-generated"],
]);

// Directives come only from the leading comment block, in the form `-- key: value`.
export function parseSqleqPair(text: string, file: string): SqleqPair {
  const lines = text.split("\n");
  const bodyStart = lines.findIndex((line) => line.trim() !== "" && !line.startsWith("--"));
  const header = new Map<string, string>();
  for (const line of lines.slice(0, bodyStart < 0 ? lines.length : bodyStart)) {
    const directive = /^-- ([a-z][a-z0-9 -]*): (.*)$/.exec(line);
    if (directive?.[1] !== undefined) header.set(directive[1], (directive[2] ?? "").trim());
  }
  const truth = TRUTHS.get(header.get("truth") ?? "");
  const binding = BINDINGS.get(header.get("binding") ?? "index");
  if (truth === undefined || binding === undefined) {
    throw new Error(`${file}: expected a truth directive and a known binding`);
  }
  const statements = splitSqlStatements(lines.slice(Math.max(bodyStart, 0)).join("\n"));
  const q2 = statements.pop();
  const q1 = statements.pop();
  if (q1 === undefined || q2 === undefined) throw new Error(`${file}: expected two queries`);
  return { file, truth, binding, setup: statements, q1, q2 };
}

export async function readSqleqPairs(corpusDir: string): Promise<SqleqPair[]> {
  const root = path.join(corpusDir, SQLEQ_PAIRS_DIR);
  const files = await Array.fromAsync(new Bun.Glob("*/*.sql").scan({ cwd: root }));
  files.sort();
  return Promise.all(
    files.map(async (file) => parseSqleqPair(await Bun.file(path.join(root, file)).text(), file)),
  );
}

export async function readParsevalPairs(corpusDir: string): Promise<ParsevalPair[]> {
  const file = path.join(corpusDir, PARSEVAL_CSV);
  const columns = ["db_id", "val_id", "original_sql", "equiv", "rewritten_sql", "speedup"] as const;
  const rows = csvRows(await Bun.file(file).text(), columns, file);
  return rows.map((row, i) => {
    const where = `${file}:${i + 2}`;
    const speedup = Number(row("speedup"));
    if (!["True", "False"].includes(row("equiv")) || !Number.isFinite(speedup)) {
      throw new Error(`${where}: expected equiv True|False and a numeric speedup`);
    }
    return {
      database: row("db_id"),
      valId: row("val_id"),
      originalSql: singleStatement(row("original_sql"), `${where} original_sql`),
      rewrittenSql: singleStatement(row("rewritten_sql"), `${where} rewritten_sql`),
      equivalent: row("equiv") === "True",
      speedup,
    };
  });
}
