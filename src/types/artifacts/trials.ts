import { isRunId, isTaskId } from "../ids.ts";
import type { Result } from "../result.ts";
import type { ExecOutcome } from "../sandbox.ts";
import {
  child,
  type Choices,
  fail,
  jsonLines,
  list,
  type Node,
  node,
  nullable,
  num,
  oneOf,
  str,
  text,
} from "../json.ts";
import { GATE_ENDPOINTS, GATE_ERROR_CODES } from "../members.ts";
import type { DbCallEntry, Submission, TaintReason, TrialLedger } from "../ledger.ts";
import type {
  HarnessExitInfo,
  SqlwsUse,
  StatsProvenance,
  TrialCost,
  TrialRecord,
} from "../trial.ts";
import type { ModelTokenUsage, UsageByModel } from "../usage.ts";

const STATS_PROVENANCE = {
  wire_verified: true,
  cli_stream_unverified: true,
} as const satisfies Choices<StatsProvenance>;
const OUTCOME_KINDS = {
  exited: true,
  timed_out: true,
  aborted: true,
} as const satisfies Choices<ExecOutcome["kind"]>;
const SUBMISSION_KINDS = {
  sealed: true,
  answer_file: true,
  none: true,
} as const satisfies Choices<Submission["kind"]>;
const TAINT_KINDS = {
  unauthorized_model: true,
  blocked_egress: true,
} as const satisfies Choices<TaintReason["kind"]>;
const COST_KINDS = { priced: true, unpriced: true } as const satisfies Choices<TrialCost["kind"]>;

function usageByModel(n: Node): UsageByModel {
  const usage = (u: Node): ModelTokenUsage => ({
    uncachedInputTokens: num(u, "uncachedInputTokens"),
    cacheReadTokens: num(u, "cacheReadTokens"),
    cacheWriteTokens: num(u, "cacheWriteTokens"),
    cacheWrite1hTokens: num(u, "cacheWrite1hTokens"),
    reasoningTokens: num(u, "reasoningTokens"),
    outputTokens: num(u, "outputTokens"),
    requestCount: num(u, "requestCount"),
  });
  return Object.fromEntries(Object.keys(n.value).map((model) => [model, usage(child(n, model))]));
}

function harnessExit(n: Node): HarnessExitInfo {
  const outcome = child(n, "outcome");
  const kind = oneOf(outcome, "kind", OUTCOME_KINDS);
  return {
    outcome: kind === "exited" ? { kind, exitCode: num(outcome, "exitCode") } : { kind },
    cliReportedUsage: nullable(n, "cliReportedUsage", (p, k) => usageByModel(child(p, k))),
  };
}

function dbCall(n: Node): DbCallEntry {
  return {
    offsetMs: num(n, "offsetMs"),
    endpoint: oneOf(n, "endpoint", GATE_ENDPOINTS),
    sql: str(n, "sql"),
    execMs: num(n, "execMs"),
    rowCount: nullable(n, "rowCount", num),
    error: nullable(n, "error", (p, k) => {
      const e = child(p, k);
      return { code: oneOf(e, "code", GATE_ERROR_CODES), message: str(e, "message") };
    }),
  };
}

function ledger(n: Node): TrialLedger {
  const sub = child(n, "submission");
  const kind = oneOf(sub, "kind", SUBMISSION_KINDS);
  const nodes = <V>(key: string, read: (item: Node) => V): readonly V[] =>
    list(n, key, (item, at) => read(node(item, at)));
  return {
    usageByModel: usageByModel(child(n, "usageByModel")),
    trajectory: nodes("trajectory", dbCall),
    ttfsMs: nullable(n, "ttfsMs", num),
    ttfqMs: num(n, "ttfqMs"),
    llmNetworkMs: num(n, "llmNetworkMs"),
    dbExecMs: num(n, "dbExecMs"),
    submission: kind === "none" ? { kind } : { kind, sql: str(sub, "sql") },
    taintReasons: nodes("taintReasons", (r) => ({
      kind: oneOf(r, "kind", TAINT_KINDS),
      detail: str(r, "detail"),
    })),
  };
}

function trialCost(n: Node): TrialCost {
  if (oneOf(n, "kind", COST_KINDS) === "priced") return { kind: "priced", usd: num(n, "usd") };
  return { kind: "unpriced", models: list(n, "models", text) };
}

function sqlwsUse(n: Node): SqlwsUse {
  return {
    checks: num(n, "checks"),
    proven: num(n, "proven"),
    violated: num(n, "violated"),
    rejected: num(n, "rejected"),
    timedOut: num(n, "timedOut"),
    failed: num(n, "failed"),
    unfinished: num(n, "unfinished"),
    other: num(n, "other"),
  };
}

function trialRecord(n: Node): TrialRecord {
  const runId = str(n, "runId");
  const taskId = str(n, "taskId");
  if (!isRunId(runId)) return fail(`${n.where}.runId`, "expected a run id");
  if (!isTaskId(taskId)) return fail(`${n.where}.taskId`, "expected a task id");
  return {
    runId,
    taskId,
    agent: str(n, "agent"),
    augmentation: str(n, "augmentation"),
    statsProvenance: oneOf(n, "statsProvenance", STATS_PROVENANCE),
    startedAtIso: str(n, "startedAtIso"),
    exit: harnessExit(child(n, "exit")),
    ledger: ledger(child(n, "ledger")),
    cost: trialCost(child(n, "cost")),
    ...(n.value["sqlwsUse"] === undefined ? {} : { sqlwsUse: sqlwsUse(child(n, "sqlwsUse")) }),
  };
}

export const decodeTrials = (
  source: string,
  where: string,
): Result<readonly TrialRecord[], string> => jsonLines(source, where, trialRecord);
