import { describe, expect, expectTypeOf, test } from "bun:test";
import * as config from "../src/config.ts";
import { createDialect, type DialectFactories } from "../src/dialects/registry.ts";
import type { CanonicalRow, CanonicalTable, CanonicalValue } from "../src/types/canonical.ts";
import {
  type DbId,
  isDbId,
  isRunId,
  isTaskId,
  isTrialToken,
  type RunId,
  type TaskId,
  type TrialToken,
} from "../src/types/ids.ts";
import type { Result } from "../src/types/result.ts";
import type {
  ColumnSchema,
  ForeignKey,
  SchemaCatalog,
  SyntheticInstance,
  SyntheticTable,
  TableSchema,
} from "../src/types/schema.ts";
import type {
  OrderByKey,
  SqlAstInfo,
  SqlFeatureTag,
  SqlLiteral,
  SqlRejection,
} from "../src/types/sql-ast.ts";
import type {
  DatabaseAdmin,
  DbError,
  DialectAdapter,
  DialectConnectionConfig,
  DialectFactory,
  DialectId,
  ExecCaps,
  ExplainResult,
  PlanWarning,
  ProfileOptions,
  QueryResult,
  WorkMetrics,
} from "../src/types/dialect.ts";
import type {
  Difficulty,
  ExecutionProfile,
  TaskManifest,
  TaskSource,
  TaskSpec,
  TrackId,
} from "../src/types/task.ts";
import type { Clock, FetchFn } from "../src/types/ports.ts";
import type {
  AccessMode,
  GateQueryData,
  GateResponse,
  GateSqlRequest,
  GateSubmitData,
  ProviderId,
  TrialExit,
  TrialGatewayPort,
  TrialRegistration,
} from "../src/types/gateway.ts";
import type {
  AgentHarness,
  AgentPreset,
  ApiStyle,
  AugmentationMaterializer,
  AugmentationRequest,
  HarnessSpec,
  MaterializedAugmentation,
  TrialContext,
} from "../src/types/harness.ts";
import type { CostFn, RunConfigSnapshot } from "../src/types/run.ts";
import type {
  ExecOutcome,
  SandboxCommand,
  SandboxHandle,
  SandboxRunner,
  SandboxSpec,
  StagedFile,
} from "../src/types/sandbox.ts";
import type {
  Correctness,
  CounterexampleWitness,
  EfficiencyGrade,
  ErrorCategory,
  GradeRecord,
  MismatchCategory,
} from "../src/types/grade.ts";
import type {
  DbCallEntry,
  GateError,
  Submission,
  TaintReason,
  TrialLedger,
} from "../src/types/ledger.ts";
import type {
  HarnessExitInfo,
  StatsProvenance,
  TrialCost,
  TrialKey,
  TrialRecord,
} from "../src/types/trial.ts";
import type { ModelTokenUsage, UsageByModel } from "../src/types/usage.ts";

const ok = <V>(value: V): Result<V, never> => ({ ok: true, value });
const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const DB: DbId = brand(isDbId, "defog_academic");
const TASK: TaskId = brand(isTaskId, "defog:academic:12");
const RUN: RunId = brand(isRunId, "2026-12-11T10-00-00Z-smoke-raw");
const TOKEN: TrialToken = brand(isTrialToken, `trial_${"0f".repeat(16)}`);
const KEY: TrialKey = { runId: RUN, taskId: TASK, agent: "claude", augmentation: "raw" };
const DIALECT: DialectId = "postgres";
const TRACK: TrackId = "functional";
const MODE: AccessMode = "live-db";
const HARD: Difficulty = "hard";
const TAG: SqlFeatureTag = "joins>=3";
const SMOKE: ExecutionProfile = "smoke";
const WIRE: StatsProvenance = "wire_verified";
const PROVIDER: ProviderId = "anthropic";
const SQL: GateSqlRequest = { sql: "SELECT aid FROM author" };

const NULL: CanonicalValue = { kind: "null" };
const BIG: CanonicalRow = [{ kind: "int", value: "9007199254740993" }];
const IDS: CanonicalTable = { columns: [{ name: "aid", kind: "int" }], rows: [BIG, [NULL]] };
const NO_COLUMNS: readonly ColumnSchema[] = [];
const NO_KEYS: readonly ForeignKey[] = [];
const AUTHOR: TableSchema = {
  schema: "public",
  name: "author",
  comment: "One row per author.",
  columns: NO_COLUMNS,
  primaryKey: ["aid"],
  foreignKeys: NO_KEYS,
  ruleSql: [],
};
const CATALOG: SchemaCatalog = { dbId: DB, ddl: "CREATE TABLE author ();", tables: [AUTHOR] };
const SEED: SyntheticTable = { table: AUTHOR, rows: [BIG] };
const INSTANCE: SyntheticInstance = [SEED];
const ORDER: OrderByKey = { outputIndex: 0, descending: true, nullsFirst: false };
const LITERAL: SqlLiteral = { kind: "integer", text: "3", context: "predicate", column: "aid" };
const AST: SqlAstInfo = {
  tables: ["author"],
  orderByKeys: [ORDER],
  hasLimit: false,
  literals: [LITERAL],
  features: [TAG],
  environmentReads: [],
};
const REJECTED: SqlRejection = { reason: "writes_or_locks", message: "FOR UPDATE takes locks" };
const TIMEOUT: DbError = { kind: "timeout", message: "canceled after 30000 ms" };
const ROWS: QueryResult = { table: IDS, truncated: false, execMs: 2 };
const PLAN: ExplainResult = { planSummary: "Seq Scan on author", execMs: 1 };
const SORT: PlanWarning = "external_sort";
const WORK: WorkMetrics = {
  logicalWork: 12,
  workUnit: "pages_8kb",
  execMs: 1.5,
  diskSpill: true,
  planWarnings: [SORT],
};
const CONN: DialectConnectionConfig = {
  adminUrl: "postgres://h/a",
  readOnlyUrl: "postgres://h/r",
};
const dialect: DialectAdapter = {
  dialect: DIALECT,
  parseAndValidateSelect: (sql) => Promise.resolve(sql === SQL.sql ? ok(AST) : err(REJECTED)),
  introspectSchema: () => Promise.resolve(CATALOG),
  executeReadOnly: (_db, _sql, _caps: ExecCaps) => Promise.resolve(ok(ROWS)),
  explainOnly: () => Promise.resolve(ok(PLAN)),
  profileEfficiency: (_db, _sql, _runs: ProfileOptions) => Promise.resolve(ok(WORK)),
  evalOnSyntheticInstance: (_dbId, _instance, sqls) => Promise.resolve(ok(sqls.map(() => ok(IDS)))),
  close: () => Promise.resolve(),
};

const tokens = (parts: Partial<ModelTokenUsage>): ModelTokenUsage => {
  const none = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const zero = { ...none, cacheWrite1hTokens: 0, reasoningTokens: 0, outputTokens: 0 };
  return { ...zero, requestCount: 1, ...parts };
};
const priced = (usd: number): TrialCost => ({ kind: "priced", usd });
const USAGE: UsageByModel = { m: tokens({ uncachedInputTokens: 1_000_000 }) };
const BUSY: GateError = { code: "budget_exhausted", message: "25 of 25 queries used" };
const GATE_SEAL: GateSubmitData = { sealedAtNs: "7000000000" };
type GateReply = GateResponse<GateQueryData | GateSubmitData | ExplainResult>;
const REPLIES: readonly GateReply[] = [ok(GATE_SEAL), ok(PLAN), err(BUSY)];
const CALL: DbCallEntry = {
  offsetMs: 120,
  endpoint: "query",
  sql: SQL.sql,
  execMs: 2,
  rowCount: null,
  error: BUSY,
};
const SEALED: Submission = { kind: "sealed", sql: SQL.sql };
const TAINT: TaintReason = { kind: "unauthorized_model", detail: "claude-opus-5-5" };
const LEDGER: TrialLedger = {
  usageByModel: USAGE,
  trajectory: [CALL],
  ttfsMs: 120,
  ttfqMs: 2000,
  llmNetworkMs: 900,
  dbExecMs: 2,
  submission: SEALED,
  taintReasons: [TAINT],
};
const STYLE: ApiStyle = "anthropic-messages";
const LOOP: HarnessSpec = { kind: "api-agent", apiStyle: STYLE, maxTurns: 30 };
const PRESET: AgentPreset = {
  name: "claude",
  provider: PROVIDER,
  model: "m",
  allowedModels: ["m"],
  harness: LOOP,
};
const SOURCE: TaskSource = { repo: "defog-ai/sql-eval", path: "data/questions.csv", id: "12" };
const SPEC: TaskSpec = {
  id: TASK,
  track: TRACK,
  dbId: DB,
  dialect: DIALECT,
  question: "Which authors have no name?",
  evidence: null,
  goldSql: [SQL.sql],
  baselineSql: null,
  difficulty: HARD,
  featureTags: [TAG],
  efficiencyEligible: false,
  profiles: [SMOKE],
  source: SOURCE,
};
const MANIFEST: TaskManifest = { digestSha256: "ab".repeat(32), tasks: [SPEC] };
const DONE: ExecOutcome = { kind: "exited", exitCode: 0 };
const EXIT: HarnessExitInfo = { outcome: DONE, cliReportedUsage: USAGE };
const WITNESS: CounterexampleWitness = { instance: INSTANCE, gold: IDS, candidate: err(TIMEOUT) };
const MISMATCH: MismatchCategory = "duplicate_rows";
const STAGES: readonly Correctness[] = [
  { stage: "none", error: "no_submission" },
  { stage: "submitted", error: "timeout" },
  { stage: "exec_valid", error: MISMATCH, relaxedEx: true },
  { stage: "strict_ex", error: "hardcoded_literal" },
  { stage: "strict_ex", error: "coincidental_fp", witness: WITNESS },
  { stage: "verified_ex" },
];
const UNPROFILED: EfficiencyGrade = { kind: "profile_failed", error: TIMEOUT };
const GRADES: readonly GradeRecord[] = STAGES.map((correctness) => {
  const context = { track: TRACK, difficulty: HARD, featureTags: [TAG], detail: null };
  return { ...KEY, ...context, correctness, efficiency: UNPROFILED };
});
const RECORD: TrialRecord = {
  ...KEY,
  statsProvenance: WIRE,
  startedAtIso: "2026-12-11T10:00:00.000Z",
  exit: EXIT,
  ledger: LEDGER,
  cost: priced(1),
};
const SNAPSHOT: RunConfigSnapshot = {
  runId: RUN,
  startedAtIso: RECORD.startedAtIso,
  executionProfile: SMOKE,
  accessMode: MODE,
  augmentation: { profile: "raw", digestSha256: "cd".repeat(32) },
  agents: [PRESET],
  manifestSha256: MANIFEST.digestSha256,
  pricingSha256: "ef".repeat(32),
  sbxVersion: "0.56.0",
  templateDigest: "sha256:00",
  harnessVersions: { claude: "builtin" },
  dbSettings: { jit: "off" },
  anthropicCredential: "api_key",
};

const PRICE_TOML =
  '[models.m]\ninput = 1\ncache_read = 2\ncache_write = 4\ncache_write_1h = 32\nreasoning = 8\noutput = 16\nas_of = "2026-12-11"\nsource = "https://x.test"\n';
const PRICES: config.PricingTable = config.parsePricingToml(PRICE_TOML);
describe("contracts", () => {
  test.each([
    [isDbId, "defog_academic", true],
    [isDbId, 'x"; DROP DATABASE y; --', false],
    [isDbId, "a".repeat(64), false],
    [isTaskId, "bird:financial:89", true],
    [isTaskId, "has space", false],
    [isTrialToken, TOKEN, true],
    [isTrialToken, TOKEN.toUpperCase(), false],
    [isTrialToken, "trial_0f", false],
    [isRunId, RUN, true],
    [isRunId, "../escape", false],
  ] as const)("%p on %p is %p", (guard, raw, expected) => {
    expect(guard(raw)).toBe(expected);
  });

  test("every wire payload and run artifact survives a JSON round trip", () => {
    for (const sample of [AST, CATALOG, REPLIES, SQL, MANIFEST, RECORD, GRADES, SNAPSHOT]) {
      expect(JSON.parse(JSON.stringify(sample))).toEqual(sample);
    }
    const errors = STAGES.flatMap((stage): ErrorCategory[] => {
      return stage.stage === "verified_ex" ? [] : [stage.error];
    });
    expect(errors).toContain("coincidental_fp");
  });

  test("createDialect hands the connection to the registered factory and names a gap", async () => {
    const seen: DialectConnectionConfig[] = [];
    const factory: DialectFactory = (connection) => {
      seen.push(connection);
      return Promise.resolve(dialect);
    };
    const registered: DialectFactories = { postgres: factory };
    expect(await createDialect(DIALECT, CONN, registered)).toBe(dialect);
    expect(seen).toEqual([CONN]);
    const gap = createDialect(DIALECT, CONN, { postgres: null });
    const missing = await gap.catch((error: unknown) => error);
    expect(missing).toHaveProperty("message", expect.stringContaining('Dialect "postgres" has no'));
  });

  test("ports keep the signatures the Wave 1 lanes compile against", () => {
    const clock: Clock = { nowNs: () => BigInt(Bun.nanoseconds()) };
    const viaGlobalFetch: FetchFn = fetch;
    const price: CostFn = (usage) => config.computeCostUsd(usage, PRICES);
    expect(clock.nowNs()).toBeGreaterThan(0n);
    expect(viaGlobalFetch).toBe(fetch);
    expect(price(USAGE)).toEqual(priced(1));
    type Gate = TrialGatewayPort;
    type Box = SandboxRunner;
    type Materialized = Promise<MaterializedAugmentation>;
    expectTypeOf<Parameters<Gate["registerTrial"]>[0]>().toEqualTypeOf<TrialRegistration>();
    expectTypeOf<Parameters<Gate["finalizeTrial"]>>().toEqualTypeOf<[TrialToken, TrialExit]>();
    expectTypeOf<Parameters<Box["create"]>>().toEqualTypeOf<[SandboxSpec]>();
    expectTypeOf<Parameters<Box["copyIn"]>[1]>().toEqualTypeOf<readonly StagedFile[]>();
    expectTypeOf<Parameters<Box["exec"]>>().toEqualTypeOf<[SandboxHandle, SandboxCommand]>();
    expectTypeOf<ReturnType<Box["exec"]>>().toEqualTypeOf<Promise<ExecOutcome>>();
    expectTypeOf<Parameters<AgentHarness["runTrial"]>>().toEqualTypeOf<[TrialContext]>();
    expectTypeOf<Parameters<DatabaseAdmin["buildDatabase"]>>().toEqualTypeOf<
      [DbId, readonly string[], number]
    >();
    expectTypeOf<AugmentationMaterializer>().parameters.toEqualTypeOf<[AugmentationRequest]>();
    expectTypeOf<AugmentationMaterializer>().returns.toEqualTypeOf<Materialized>();
  });
});
