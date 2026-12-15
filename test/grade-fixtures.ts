import type { CanonicalTable, CanonicalValue } from "../src/types/canonical.ts";
import { isDbId, isRunId, isTaskId } from "../src/types/ids.ts";
import type { ColumnSchema, SchemaCatalog, TableSchema } from "../src/types/schema.ts";
import type { DbError, DialectAdapter, ProfileOptions } from "../src/types/dialect.ts";
import type { TaskSpec } from "../src/types/task.ts";
import type { RunConfigSnapshot } from "../src/types/run.ts";
import type { TaintReason } from "../src/types/ledger.ts";
import type { TrialRecord } from "../src/types/trial.ts";

export function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

// rows is the result on the task database and synthetic the result on every synthetic instance.
interface FakeQuery {
  readonly rows: readonly string[];
  readonly synthetic?: readonly string[];
  readonly error?: DbError;
  readonly pages?: number;
  readonly tables?: readonly string[];
}

export const DB = brand(isDbId, "shop");
const TIMEOUT: DbError = { kind: "timeout", message: "ran past 30 s" };
const QUERIES: Readonly<Record<string, FakeQuery>> = {
  gold: { rows: ["Alice"], pages: 40 },
  fast: { rows: ["Alice"], pages: 10 },
  slow: { rows: ["Alice"], pages: 40 },
  fastest: { rows: ["Alice"], pages: 5 },
  lucky: { rows: ["Alice"], synthetic: ["NaN"] },
  cheat: { rows: ["Alice"], tables: [] },
  doubled: { rows: ["Alice", "Alice"] },
  wrong: { rows: ["Bob"] },
  broken: { rows: [], error: { kind: "runtime", message: "division by zero" } },
  endless: { rows: [], error: TIMEOUT },
  unprofilable: { rows: ["Alice"] },
};
const COLUMN: ColumnSchema = {
  name: "name",
  sqlType: "text",
  kind: "text",
  notNull: true,
  comment: null,
  enumValues: null,
};
const TABLE: TableSchema = {
  schema: "public",
  name: "t",
  comment: null,
  columns: [COLUMN],
  primaryKey: [],
  foreignKeys: [],
  ruleSql: ["ALTER TABLE %s ADD CHECK ((name <> ''::text))"],
};
export const CATALOG: SchemaCatalog = {
  dbId: DB,
  ddl: "CREATE TABLE t (name text);",
  tables: [TABLE],
};

// "NaN" stands for a float cell that JSON cannot hold.
export function tableOf(names: readonly string[]): CanonicalTable {
  const cell = (value: string): CanonicalValue =>
    value === "NaN" ? { kind: "float", value: Number.NaN } : { kind: "text", value };
  return { columns: [{ name: "name", kind: "text" }], rows: names.map((name) => [cell(name)]) };
}

export interface Probe {
  profiled: string[];
  inFlight: number;
  maxInFlight: number;
  options: ProfileOptions[];
}

export function fakeAdapter(probe: Probe): DialectAdapter {
  const unused = (): Promise<never> => Promise.reject(new Error("the grader must not call this"));
  const known = (sql: string): FakeQuery | undefined => QUERIES[sql];
  return {
    dialect: "postgres",
    parseAndValidateSelect: (sql) => {
      const query = known(sql);
      if (query === undefined) {
        return Promise.resolve({ ok: false, error: { reason: "syntax", message: `near ${sql}` } });
      }
      const tables = query.tables ?? ["t"];
      const ast = {
        tables,
        orderByKeys: [],
        hasLimit: false,
        literals: [],
        features: [],
        environmentReads: [],
      };
      return Promise.resolve({ ok: true, value: ast });
    },
    introspectSchema: () => Promise.resolve(CATALOG),
    executeReadOnly: (_dbId, sql) => {
      const query = known(sql);
      if (query?.error !== undefined) return Promise.resolve({ ok: false, error: query.error });
      const table = tableOf(query?.rows ?? []);
      return Promise.resolve({ ok: true, value: { table, truncated: false, execMs: 1 } });
    },
    explainOnly: unused,
    profileEfficiency: async (_dbId, sql, options) => {
      probe.inFlight += 1;
      probe.maxInFlight = Math.max(probe.maxInFlight, probe.inFlight);
      probe.profiled.push(sql);
      probe.options.push(options);
      await Bun.sleep(1);
      probe.inFlight -= 1;
      const pages = known(sql)?.pages;
      if (pages === undefined) return { ok: false, error: TIMEOUT };
      const cost = { logicalWork: pages, execMs: pages, diskSpill: false, planWarnings: [] };
      return { ok: true, value: { ...cost, workUnit: "pages_8kb" } };
    },
    evalOnSyntheticInstance: (_dbId, _instance, sqls) => {
      const results = sqls.map((sql) => {
        const query = known(sql);
        return { ok: true as const, value: tableOf(query?.synthetic ?? query?.rows ?? []) };
      });
      return Promise.resolve({ ok: true, value: results });
    },
    close: () => Promise.resolve(),
  };
}

function task(id: string, efficiencyEligible: boolean): TaskSpec {
  return {
    id: brand(isTaskId, id),
    track: "warehouse",
    dbId: DB,
    dialect: "postgres",
    question: "Who placed the order?",
    evidence: null,
    goldSql: ["gold"],
    baselineSql: null,
    difficulty: "simple",
    featureTags: [],
    efficiencyEligible,
    profiles: ["smoke"],
    source: { repo: "fixture", path: "tasks", id },
  };
}

export const TASKS = [task("scored", true), task("plain", false)];
const NO_TAINT: readonly TaintReason[] = [];
export const TAINT: readonly TaintReason[] = [
  { kind: "unauthorized_model", detail: "request for x" },
];

export function trial(run: string, agent: string, sql: string | null, extra = {}): TrialRecord {
  const options = { taskId: "scored", taint: NO_TAINT, ...extra };
  return {
    runId: brand(isRunId, run),
    taskId: brand(isTaskId, options.taskId),
    agent,
    augmentation: "raw",
    statsProvenance: "wire_verified",
    startedAtIso: "2026-12-11T10:00:00Z",
    exit: { outcome: { kind: "exited", exitCode: 0 }, cliReportedUsage: null },
    ledger: {
      usageByModel: {},
      trajectory: [],
      ttfsMs: null,
      ttfqMs: 10,
      llmNetworkMs: 0,
      dbExecMs: 0,
      submission: sql === null ? { kind: "none" } : { kind: "sealed", sql },
      taintReasons: options.taint,
    },
    cost: { kind: "priced", usd: 0 },
  };
}

export function snapshot(run: string, manifestSha256: string): RunConfigSnapshot {
  return {
    runId: brand(isRunId, run),
    startedAtIso: "2026-12-11T10:00:00Z",
    executionProfile: "smoke",
    accessMode: "live-db",
    augmentation: { profile: "raw", digestSha256: "0".repeat(64) },
    agents: [],
    manifestSha256: manifestSha256.repeat(64),
    pricingSha256: "1".repeat(64),
    sbxVersion: "not used",
    templateDigest: "not used",
    harnessVersions: {},
    dbSettings: {},
    anthropicCredential: "subscription",
  };
}
