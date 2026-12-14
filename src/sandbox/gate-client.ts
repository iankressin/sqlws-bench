import type { FetchFn, GateError, GateQueryData, GateSqlRequest, Result } from "../types.ts";

const GATE_REQUEST_TIMEOUT_MS = 120_000;
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

const USAGE = `usage: sqlbench query <sql>     sqlbench query -f <file>
       sqlbench explain <sql>   sqlbench explain -f <file>
       sqlbench submit <sql>    sqlbench submit -f <file>
`;

type Verb = "query" | "explain" | "submit";
type SqlSource =
  | { readonly kind: "inline"; readonly sql: string }
  | { readonly kind: "file"; readonly path: string };
type Fields = Readonly<Record<string, unknown>>;

export interface GateClientOptions {
  readonly argv: readonly string[];
  readonly gateUrl: string | undefined;
  readonly token: string | undefined;
  readonly fetch: FetchFn;
  readonly readFile: (path: string) => Promise<string>;
  readonly write: (text: string) => void;
}

const GATE_ERROR_CODES: Readonly<Record<GateError["code"], true>> = {
  unknown_trial: true,
  trial_sealed: true,
  budget_exhausted: true,
  mode_forbidden: true,
  bad_request: true,
  sql_rejected: true,
  db_error: true,
  timeout: true,
  gateway_fault: true,
};

// Quote any text a reader could mistake for SQL NULL, or that would break the column layout.
const NEEDS_QUOTES = /^null$|^"|^\s|\s$|[|\p{Cc}]/iu;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCellRow(value: unknown, width: number): value is readonly (string | null)[] {
  return (
    Array.isArray(value) &&
    value.length === width &&
    value.every((cell: unknown) => cell === null || typeof cell === "string")
  );
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function decodeQueryData(value: unknown): GateQueryData | null {
  if (!isFields(value)) return null;
  const { columns, rows, truncated, execMs, queriesRemaining } = value;
  if (!isStringList(columns) || !Array.isArray(rows) || typeof truncated !== "boolean") return null;
  if (typeof execMs !== "number" || typeof queriesRemaining !== "number") return null;
  const cells: (readonly (string | null)[])[] = [];
  for (const row of rows) {
    if (!isCellRow(row, columns.length)) return null;
    cells.push(row);
  }
  return { columns, rows: cells, truncated, execMs, queriesRemaining };
}

function renderCell(cell: string | null): string {
  if (cell === null) return "NULL";
  return NEEDS_QUOTES.test(cell) ? JSON.stringify(cell) : cell;
}

function renderTable(data: GateQueryData): string {
  const body = data.rows.map((row) => row.map(renderCell));
  const widths = data.columns.map((name, index) =>
    Math.max(name.length, ...body.map((row) => (row[index] ?? "").length)),
  );
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => cell.padEnd(widths[index] ?? 0))
      .join(" | ")
      .trimEnd();
  const count = `${data.rows.length} row${data.rows.length === 1 ? "" : "s"}`;
  const truncated = data.truncated ? ", truncated" : "";
  const footer = `(${count}${truncated}, ${data.execMs} ms, ${data.queriesRemaining} queries left)`;
  const rule = widths.map((width) => "-".repeat(width)).join("-+-");
  return `${[line(data.columns), rule, ...body.map(line), footer].join("\n")}\n`;
}

const RENDER_SUCCESS: Readonly<Record<Verb, (value: unknown) => string | null>> = {
  query: (value) => {
    const data = decodeQueryData(value);
    return data === null ? null : renderTable(data);
  },
  explain: (value) => {
    if (!isFields(value)) return null;
    const { planSummary, execMs } = value;
    if (typeof planSummary !== "string" || typeof execMs !== "number") return null;
    return `${planSummary}\n(planned in ${execMs} ms)\n`;
  },
  submit: (value) =>
    isFields(value) && typeof value["sealedAtNs"] === "string"
      ? "Submitted. The trial is sealed and accepts no further queries.\n"
      : null,
};

function isGateCode(value: unknown): value is GateError["code"] {
  return typeof value === "string" && Object.hasOwn(GATE_ERROR_CODES, value);
}

function decodeGateError(value: unknown): GateError | null {
  if (!isFields(value)) return null;
  const { code, message } = value;
  return isGateCode(code) && typeof message === "string" ? { code, message } : null;
}

function parseJson(text: string): Result<unknown, string> {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}

// The outer error says why the body is not a gate envelope at all.
function decodeEnvelope(text: string): Result<Result<unknown, GateError>, string> {
  const parsed = parseJson(text);
  if (!parsed.ok) return parsed;
  const body = parsed.value;
  if (isFields(body) && body["ok"] === true && "value" in body) {
    return { ok: true, value: { ok: true, value: body["value"] } };
  }
  const error = isFields(body) && body["ok"] === false ? decodeGateError(body["error"]) : null;
  if (error === null) return { ok: false, error: "expected a gate response envelope" };
  return { ok: true, value: { ok: false, error } };
}

function isVerb(value: string | undefined): value is Verb {
  return value !== undefined && Object.hasOwn(RENDER_SUCCESS, value);
}

function parseInvocation(
  argv: readonly string[],
): { readonly verb: Verb; readonly source: SqlSource } | null {
  const [verb, first, second, ...rest] = argv;
  if (!isVerb(verb) || first === undefined || rest.length > 0) return null;
  if (first === "-f")
    return second === undefined ? null : { verb, source: { kind: "file", path: second } };
  return second === undefined ? { verb, source: { kind: "inline", sql: first } } : null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").trim();
}

async function loadSql(source: SqlSource, options: GateClientOptions): Promise<string | null> {
  if (source.kind === "inline") return source.sql;
  try {
    return await options.readFile(source.path);
  } catch (error) {
    options.write(`sqlbench: cannot read ${source.path}: ${oneLine(errorText(error))}\n`);
    return null;
  }
}

async function callGate(
  verb: Verb,
  sql: string,
  options: GateClientOptions & { readonly gateUrl: string; readonly token: string },
): Promise<number> {
  const body: GateSqlRequest = { sql };
  const url = `${options.gateUrl.replace(/\/+$/, "")}/db/${encodeURIComponent(options.token)}/${verb}`;
  const request = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(GATE_REQUEST_TIMEOUT_MS),
  });
  let status: number;
  let text: string;
  try {
    const response = await options.fetch(request);
    status = response.status;
    text = await response.text();
  } catch (error) {
    options.write(`sqlbench: gate request failed: ${oneLine(errorText(error))}\n`);
    return EXIT_FAILED;
  }
  const reply = renderReply(verb, status, text);
  options.write(reply.text);
  return reply.exitCode;
}

function renderReply(
  verb: Verb,
  status: number,
  text: string,
): { readonly exitCode: number; readonly text: string } {
  const fail = (reason: string) => ({ exitCode: EXIT_FAILED, text: `sqlbench: ${reason}\n` });
  const envelope = decodeEnvelope(text);
  if (!envelope.ok) {
    return fail(`gate replied HTTP ${status} with an unreadable body: ${oneLine(envelope.error)}`);
  }
  const reply = envelope.value;
  if (!reply.ok) return fail(`${reply.error.code}: ${oneLine(reply.error.message)}`);
  const rendered = RENDER_SUCCESS[verb](reply.value);
  if (rendered === null) return fail(`gate replied HTTP ${status} with a malformed ${verb} result`);
  return { exitCode: EXIT_OK, text: rendered };
}

export async function runGateClient(options: GateClientOptions): Promise<number> {
  const invocation = parseInvocation(options.argv);
  if (invocation === null) {
    options.write(USAGE);
    return EXIT_USAGE;
  }
  const { gateUrl, token } = options;
  if (gateUrl === undefined || gateUrl === "" || token === undefined || token === "") {
    options.write("sqlbench: SQLBENCH_GATE_URL and SQLBENCH_TRIAL_TOKEN must both be set\n");
    return EXIT_FAILED;
  }
  const sql = await loadSql(invocation.source, options);
  if (sql === null) return EXIT_USAGE;
  if (sql.trim() === "") {
    options.write("sqlbench: the SQL text is empty\n");
    return EXIT_USAGE;
  }
  return callGate(invocation.verb, sql, { ...options, gateUrl, token });
}
