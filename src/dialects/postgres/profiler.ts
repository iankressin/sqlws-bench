import type { SQL } from "bun";
import type {
  ExplainResult,
  PlanWarning,
  ProfileOptions,
  WorkMetrics,
} from "../../types/dialect.ts";
import { type DbResult, elapsedMs, inReadOnlyQuery } from "./driver.ts";
import { isJsonList, isJsonObject } from "../../types/json.ts";
import { field } from "./parser.ts";

type PlanNode = Readonly<Record<string, unknown>>;
interface PlanRun {
  readonly root: PlanNode;
  readonly execMs: number;
}

// A node's buffer counts already include its children, so only the root is summed.
const PAGE_COUNTERS = [
  "Shared Hit Blocks",
  "Shared Read Blocks",
  "Temp Read Blocks",
  "Temp Written Blocks",
];
const TEMP_COUNTERS = ["Temp Read Blocks", "Temp Written Blocks"];

function childPlans(node: PlanNode): PlanNode[] {
  const plans = node["Plans"];
  return isJsonList(plans) ? plans.filter(isJsonObject) : [];
}

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...childPlans(node).flatMap(planNodes)];
}

// Without a join filter, the inner side needs an index condition on the outer row; otherwise
// every outer row meets every inner row.
function isCartesianNestedLoop(node: PlanNode): boolean {
  if (node["Node Type"] !== "Nested Loop" || node["Join Filter"] !== undefined) return false;
  const inner = childPlans(node)[1];
  if (inner === undefined) return false;
  return planNodes(inner).every(
    (n) => n["Index Cond"] === undefined && n["Recheck Cond"] === undefined,
  );
}

const PLAN_WARNING_RULES: readonly (readonly [PlanWarning, (node: PlanNode) => boolean])[] = [
  ["external_sort", (node) => node["Sort Space Type"] === "Disk"],
  ["multi_batch_hash", (node) => Number(node["Hash Batches"] ?? 1) > 1],
  ["cartesian_nested_loop", isCartesianNestedLoop],
];

function sumCounters(node: PlanNode, counters: readonly string[]): number {
  return counters.reduce((sum, counter) => sum + Number(node[counter] ?? 0), 0);
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? upper) + upper) / 2;
}

function parsePlanRun(document: unknown): PlanRun {
  const top = isJsonList(document) ? document[0] : undefined;
  const root = field(top, "Plan");
  const execMs = field(top, "Execution Time");
  if (!isJsonObject(root) || typeof execMs !== "number") {
    throw new Error("EXPLAIN (ANALYZE, FORMAT JSON) returned no Plan or Execution Time");
  }
  return { root, execMs };
}

function summarizeRuns(runs: readonly PlanRun[]): WorkMetrics {
  const last = runs.at(-1);
  if (last === undefined) throw new RangeError("profileEfficiency needs at least one measured run");
  const nodes = planNodes(last.root);
  return {
    logicalWork: median(runs.map((run) => sumCounters(run.root, PAGE_COUNTERS))),
    workUnit: "pages_8kb",
    execMs: median(runs.map((run) => run.execMs)),
    diskSpill: sumCounters(last.root, TEMP_COUNTERS) > 0,
    planWarnings: PLAN_WARNING_RULES.filter(([, matches]) => nodes.some(matches)).map(
      ([warning]) => warning,
    ),
  };
}

export async function explainOnly(
  pool: SQL,
  sql: string,
  timeoutMs: number,
): DbResult<ExplainResult> {
  return inReadOnlyQuery(pool, sql, timeoutMs, async (conn) => {
    const startNs = Bun.nanoseconds();
    const rows = await conn.unsafe<unknown[][]>(`EXPLAIN (FORMAT TEXT) ${sql}`).values();
    const lines = rows.flatMap(([line]) => (typeof line === "string" ? [line] : []));
    return { planSummary: lines.join("\n"), execMs: elapsedMs(startNs) };
  });
}

// statement_timeout bounds one statement, so each run gets only what is left of the whole budget.
async function explainRuns(
  conn: SQL,
  sql: string,
  options: ProfileOptions,
  startNs: number,
): DbResult<WorkMetrics> {
  const runs: PlanRun[] = [];
  for (let run = 0; run < options.warmupRuns + options.measuredRuns; run += 1) {
    const remainingMs = options.timeoutMs - elapsedMs(startNs);
    if (remainingMs <= 0) {
      const message = `Profiling ran past its ${options.timeoutMs} ms budget.`;
      return { ok: false, error: { kind: "timeout", message } };
    }
    await conn.unsafe("SELECT set_config('statement_timeout', $1, true)", [
      String(Math.ceil(remainingMs)),
    ]);
    const rows = await conn
      .unsafe<unknown[][]>(`EXPLAIN (ANALYZE, BUFFERS, WAL, FORMAT JSON) ${sql}`)
      .values();
    if (run >= options.warmupRuns) runs.push(parsePlanRun(rows[0]?.[0]));
  }
  return { ok: true, value: summarizeRuns(runs) };
}

export async function profileEfficiency(
  pool: SQL,
  sql: string,
  options: ProfileOptions,
): DbResult<WorkMetrics> {
  const startNs = Bun.nanoseconds();
  const profiled = await inReadOnlyQuery(pool, sql, options.timeoutMs, (conn) =>
    explainRuns(conn, sql, options, startNs),
  );
  return profiled.ok ? profiled.value : profiled;
}
