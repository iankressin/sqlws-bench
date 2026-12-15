import type { CanonicalValue } from "../types/canonical.ts";
import type { Result } from "../types/result.ts";
import type { SqlRejection } from "../types/sql-ast.ts";
import type {
  DbError,
  DialectAdapter,
  DialectId,
  ExecCaps,
  ExplainResult,
} from "../types/dialect.ts";
import type { Clock } from "../types/ports.ts";
import type {
  GateQueryData,
  GateResponse,
  GateSubmitData,
  TrialExit,
  TrialRegistration,
} from "../types/gateway.ts";
import { decodeJson, isJsonObject } from "../types/json.ts";
import type {
  DbCallEntry,
  GateEndpoint,
  GateError,
  Submission,
  TrialLedger,
} from "../types/ledger.ts";

const NS_PER_MS = 1_000_000;
const MICROS_PER_MS = 1_000n;
const EXPLORATORY_QUERY_TIMEOUT_MS = 30_000;
const EXPLORATORY_MAX_ROWS = 50;
const MAX_GATE_RESPONSE_BYTES = 16 * 1024;
const MAX_SQL_CHARS = 64 * 1024;
// JSON spells one character in at most 6 bytes (\u0000), so this admits any SQL of MAX_SQL_CHARS
// inside its {"sql": ...} envelope.
export const MAX_SQL_BODY_BYTES = 6 * MAX_SQL_CHARS + 1024;

export const EXPLORATORY_EXEC_CAPS: ExecCaps = {
  timeoutMs: EXPLORATORY_QUERY_TIMEOUT_MS,
  maxRows: EXPLORATORY_MAX_ROWS,
  maxBytes: MAX_GATE_RESPONSE_BYTES,
};

const STATUS: Readonly<Record<GateError["code"], number>> = {
  unknown_trial: 404,
  trial_sealed: 409,
  budget_exhausted: 429,
  mode_forbidden: 403,
  bad_request: 400,
  sql_rejected: 400,
  db_error: 400,
  timeout: 504,
  gateway_fault: 500,
};

const DB_ERROR_CODES: Readonly<Record<DbError["kind"], GateError["code"]>> = {
  syntax: "db_error",
  catalog: "db_error",
  runtime: "db_error",
  timeout: "timeout",
  rejected: "sql_rejected",
};

type GateLedger = Pick<TrialLedger, "trajectory" | "ttfsMs" | "ttfqMs" | "dbExecMs" | "submission">;

interface GateDeps {
  readonly clock: Clock;
  readonly dialects: (dialect: DialectId) => DialectAdapter;
  readonly execCaps: ExecCaps;
}

// revocation is the single source of truth for a dead token. sealed only keeps what was submitted.
export interface GateTrial {
  readonly registration: TrialRegistration;
  readonly startNs: bigint;
  readonly onSealed: () => void;
  readonly revocation: AbortController;
  readonly trajectory: DbCallEntry[];
  sealed: { readonly sql: string; readonly atNs: bigint } | null;
  firstSqlNs: bigint | null;
  queriesUsed: number;
}

interface GateCall<E extends GateEndpoint> {
  readonly trial: GateTrial;
  readonly endpoint: E;
  readonly sql: string;
  readonly receivedNs: bigint;
}

interface Outcome {
  readonly reply: GateResponse<GateQueryData | ExplainResult>;
  readonly rowCount: number | null;
}

export function nsToMs(ns: bigint): number {
  return Number(ns) / NS_PER_MS;
}

function gateReply<T>(reply: GateResponse<T>): Response {
  return Response.json(reply, { status: reply.ok ? 200 : STATUS[reply.error.code] });
}

export function denial(code: GateError["code"], message: string): Response {
  return gateReply({ ok: false, error: { code, message } });
}

export function sealedDenial(): Response {
  return denial("trial_sealed", "This trial is sealed. It accepts no further requests.");
}

export function openGateTrial(
  registration: TrialRegistration,
  startNs: bigint,
  onSealed: () => void,
): GateTrial {
  return {
    registration,
    startNs,
    onSealed,
    revocation: new AbortController(),
    trajectory: [],
    sealed: null,
    firstSqlNs: null,
    queriesUsed: 0,
  };
}

function renderTimestamp(micros: string): string {
  if (!/^-?\d+$/.test(micros)) return micros;
  const total = BigInt(micros);
  const subMs = ((total % MICROS_PER_MS) + MICROS_PER_MS) % MICROS_PER_MS;
  // Date only formats this database value here. It never reads the wall clock.
  const date = new Date(Number((total - subMs) / MICROS_PER_MS));
  if (Number.isNaN(date.getTime())) return micros;
  return `${date.toISOString().slice(0, -1)}${subMs.toString().padStart(3, "0")}Z`;
}

function renderCell(cell: CanonicalValue): string | null {
  switch (cell.kind) {
    case "null":
      return null;
    case "bool":
    case "float":
      return String(cell.value);
    case "timestamp_utc":
      return renderTimestamp(cell.value);
    case "bytes":
      return `\\x${cell.value}`;
    case "int":
    case "decimal":
    case "text":
    case "date":
    case "json":
      return cell.value;
  }
}

// Returns null once the body declares or streams more than MAX_SQL_BODY_BYTES, before buffering it.
async function readCappedBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > MAX_SQL_BODY_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of request.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > MAX_SQL_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

async function readSql(request: Request): Promise<Result<string, GateError>> {
  const body = await readCappedBody(request);
  const decoded = body === null ? null : decodeJson(body);
  const sql =
    decoded?.ok === true && isJsonObject(decoded.value) ? decoded.value["sql"] : undefined;
  if (typeof sql === "string" && sql.length <= MAX_SQL_CHARS) return { ok: true, value: sql };
  const message = `Send a JSON body {"sql": "SELECT ..."} of at most ${MAX_SQL_CHARS} characters.`;
  return { ok: false, error: { code: "bad_request", message } };
}

function log(
  call: GateCall<GateEndpoint>,
  result: Pick<DbCallEntry, "execMs" | "rowCount" | "error">,
): void {
  const offsetMs = nsToMs(call.receivedNs - call.trial.startNs);
  call.trial.trajectory.push({ offsetMs, endpoint: call.endpoint, sql: call.sql, ...result });
}

function refuse(call: GateCall<GateEndpoint>, error: GateError, execMs = 0): Response {
  log(call, { execMs, rowCount: null, error });
  return gateReply({ ok: false, error });
}

function rejected(rejection: SqlRejection): GateError {
  return { code: "sql_rejected", message: `${rejection.reason}: ${rejection.message}` };
}

async function run(deps: GateDeps, call: GateCall<"query" | "explain">): Promise<Outcome> {
  const { registration } = call.trial;
  const adapter = deps.dialects(registration.dialect);
  const failed = (error: GateError): Outcome => ({ reply: { ok: false, error }, rowCount: null });
  const dbFailed = (error: DbError): Outcome =>
    failed({ code: DB_ERROR_CODES[error.kind], message: `${error.kind}: ${error.message}` });

  const parsed = await adapter.parseAndValidateSelect(call.sql);
  if (!parsed.ok) return failed(rejected(parsed.error));
  if (call.endpoint === "explain") {
    const plan = await adapter.explainOnly(registration.dbId, call.sql, deps.execCaps.timeoutMs);
    return plan.ok ? { reply: plan, rowCount: null } : dbFailed(plan.error);
  }
  const result = await adapter.executeReadOnly(registration.dbId, call.sql, deps.execCaps);
  if (!result.ok) return dbFailed(result.error);
  const { table, truncated, execMs } = result.value;
  const data: GateQueryData = {
    columns: table.columns.map((column) => column.name),
    rows: table.rows.map((row) => row.map(renderCell)),
    truncated,
    execMs,
    queriesRemaining: registration.queryBudget - call.trial.queriesUsed,
  };
  return { reply: { ok: true, value: data }, rowCount: table.rows.length };
}

async function explore(deps: GateDeps, call: GateCall<"query" | "explain">): Promise<Response> {
  const { trial } = call;
  const { accessMode, queryBudget } = trial.registration;
  if (call.endpoint === "query" && accessMode === "schema-only") {
    const message = "schema-only mode returns no table rows. Use explain to check a query.";
    return refuse(call, { code: "mode_forbidden", message });
  }
  if (trial.queriesUsed >= queryBudget) {
    const message = `The budget of ${queryBudget} exploratory queries is spent. Submit an answer.`;
    return refuse(call, { code: "budget_exhausted", message });
  }
  // Reserve the budget slot before the first await so concurrent requests cannot overspend it.
  trial.queriesUsed += 1;
  const startedNs = deps.clock.nowNs();
  const outcome = await run(deps, call);
  // A seal that landed while this ran froze the ledger, so the result is dropped unrecorded.
  if (trial.revocation.signal.aborted) return sealedDenial();
  const execMs = nsToMs(deps.clock.nowNs() - startedNs);
  log(call, {
    execMs,
    rowCount: outcome.rowCount,
    error: outcome.reply.ok ? null : outcome.reply.error,
  });
  return gateReply(outcome.reply);
}

async function submit(deps: GateDeps, call: GateCall<"submit">): Promise<Response> {
  const { trial, sql } = call;
  const startedNs = deps.clock.nowNs();
  const adapter = deps.dialects(trial.registration.dialect);
  const parsed = await adapter.parseAndValidateSelect(sql);
  // No await may sit between this check and the revocation, or two submits could both win.
  if (trial.revocation.signal.aborted) return sealedDenial();
  const nowNs = deps.clock.nowNs();
  const execMs = nsToMs(nowNs - startedNs);
  if (!parsed.ok) return refuse(call, rejected(parsed.error), execMs);
  trial.sealed = { sql, atNs: nowNs };
  trial.revocation.abort();
  log(call, { execMs, rowCount: null, error: null });
  trial.onSealed();
  return gateReply<GateSubmitData>({ ok: true, value: { sealedAtNs: nowNs.toString() } });
}

export async function handleDbRequest(
  deps: GateDeps,
  trial: GateTrial,
  endpoint: GateEndpoint,
  request: Request,
): Promise<Response> {
  const receivedNs = deps.clock.nowNs();
  const body = await readSql(request);
  if (trial.revocation.signal.aborted) return sealedDenial();
  if (!body.ok) return gateReply(body);
  trial.firstSqlNs ??= receivedNs;
  const sql = body.value;
  if (endpoint === "submit") return submit(deps, { trial, endpoint, sql, receivedNs });
  return explore(deps, { trial, endpoint, sql, receivedNs });
}

function submissionOf(trial: GateTrial, exit: TrialExit): Submission {
  if (trial.sealed !== null) return { kind: "sealed", sql: trial.sealed.sql };
  if (exit.answerFileSql !== null) return { kind: "answer_file", sql: exit.answerFileSql };
  return { kind: "none" };
}

// cutoffNs is the instant the ledger froze: the seal, or process exit when the agent never sealed.
export function closeGateTrial(
  trial: GateTrial,
  exit: TrialExit,
): { readonly cutoffNs: bigint; readonly ledger: GateLedger } {
  const cutoffNs = trial.sealed?.atNs ?? exit.exitedAtNs;
  const submission = submissionOf(trial, exit);
  trial.revocation.abort();
  const ledger: GateLedger = {
    trajectory: [...trial.trajectory],
    ttfsMs: trial.firstSqlNs === null ? null : nsToMs(trial.firstSqlNs - trial.startNs),
    ttfqMs: nsToMs(cutoffNs - trial.startNs),
    dbExecMs: trial.trajectory.reduce((total, entry) => total + entry.execMs, 0),
    submission,
  };
  return { cutoffNs, ledger };
}
