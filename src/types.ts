type Brand<T, B extends string> = T & { readonly __brand: B };
type StringMap = Readonly<Record<string, string>>;

export type TaskId = Brand<string, "TaskId">;
export type DbId = Brand<string, "DbId">;
export type TrialToken = Brand<string, "TrialToken">;
export type RunId = Brand<string, "RunId">;

export const isTaskId = (raw: string): raw is TaskId =>
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw);

// A DbId names one database on the server, so it must be a safe unquoted SQL identifier.
export const isDbId = (raw: string): raw is DbId => /^[a-z][a-z0-9_]{0,62}$/.test(raw);

// 128 random bits. The sandbox holds this sentinel in place of every real provider key.
export const isTrialToken = (raw: string): raw is TrialToken => /^trial_[0-9a-f]{32}$/.test(raw);

export const isRunId = (raw: string): raw is RunId =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw);

export type DialectId = "postgres";
export type TrackId = "functional" | "dirty_schema" | "warehouse" | "optimize";
export type ExecutionProfile = "smoke" | "core" | "full";
export type AccessMode = "live-db" | "schema-only";
export type StatsProvenance = "wire_verified" | "cli_stream_unverified";
export type ProviderId = "anthropic" | "openai" | "xai" | "gemini" | "moonshot" | "openrouter";
export type Difficulty = "simple" | "moderate" | "hard";

export type Result<T, E> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

// int and decimal are exact decimal strings, timestamp_utc is epoch microseconds, bytes is hex.
type StringKind = "int" | "decimal" | "text" | "bytes" | "date" | "timestamp_utc" | "json";
export type CanonicalValue =
  | { readonly kind: "null" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: StringKind; readonly value: string };

export type CanonicalRow = readonly CanonicalValue[];

export interface CanonicalTable {
  readonly columns: readonly { readonly name: string; readonly kind: CanonicalValue["kind"] }[];
  readonly rows: readonly CanonicalRow[];
}

export interface ColumnSchema {
  readonly name: string;
  readonly sqlType: string;
  readonly kind: CanonicalValue["kind"];
  readonly notNull: boolean;
  readonly comment: string | null;
  readonly enumValues: readonly string[] | null;
}

export interface ForeignKey {
  readonly columns: readonly string[];
  readonly refSchema: string;
  readonly refTable: string;
  readonly refColumns: readonly string[];
}

export interface TableSchema {
  readonly schema: string;
  readonly name: string;
  readonly comment: string | null;
  readonly columns: readonly ColumnSchema[];
  readonly primaryKey: readonly string[];
  readonly foreignKeys: readonly ForeignKey[];
  // Each CHECK or unique rule as one statement in the dialect's own SQL, with %s for the table.
  // The grader never parses it. Only the dialect that rendered it runs it, on a synthetic copy.
  readonly ruleSql: readonly string[];
}

export interface SchemaCatalog {
  readonly dbId: DbId;
  readonly ddl: string;
  readonly tables: readonly TableSchema[];
}

export interface SyntheticTable {
  readonly table: TableSchema;
  readonly rows: readonly CanonicalRow[];
}

export type SyntheticInstance = readonly SyntheticTable[];

type ParsedFeatureTag =
  "joins>=3" | "window" | "cte" | "subquery" | "set_op" | "case_agg" | "ratio_div";
export type SqlFeatureTag = ParsedFeatureTag | "null_trap" | "sargability" | "rewrite";

// outputIndex is null when the sort expression is not an output column, so its ties are hidden,
// or when SELECT * hides the column's position. outputName then names it in the result header.
export interface OrderByKey {
  readonly outputIndex: number | null;
  readonly outputName?: string;
  readonly descending: boolean;
  readonly nullsFirst: boolean;
}

export interface SqlLiteral {
  readonly kind: "string" | "integer" | "decimal" | "boolean" | "null";
  readonly text: string;
  readonly context: "projection" | "predicate" | "limit" | "other";
  readonly column: string | null;
}

// environmentReads lists what the query reads besides table rows: the session, the catalogs,
// statistics, storage or its own text. Exploration may. A graded submission may not.
export interface SqlAstInfo {
  readonly tables: readonly string[];
  readonly orderByKeys: readonly OrderByKey[];
  readonly hasLimit: boolean;
  readonly literals: readonly SqlLiteral[];
  readonly features: readonly SqlFeatureTag[];
  readonly environmentReads: readonly string[];
}

export interface SqlRejection {
  readonly reason: "syntax" | "not_single_select" | "writes_or_locks" | "forbidden_function";
  readonly message: string;
}

export interface DbError {
  readonly kind: "syntax" | "catalog" | "timeout" | "runtime" | "rejected";
  readonly message: string;
}

export interface ExecCaps {
  readonly timeoutMs: number;
  readonly maxRows: number;
  readonly maxBytes: number;
}

export interface QueryResult {
  readonly table: CanonicalTable;
  readonly truncated: boolean;
  readonly execMs: number;
}

export type ExplainResult = { readonly planSummary: string; readonly execMs: number };

export interface ProfileOptions {
  readonly warmupRuns: number;
  readonly measuredRuns: number;
  readonly timeoutMs: number;
}

export type PlanWarning = "external_sort" | "multi_batch_hash" | "cartesian_nested_loop";

export interface WorkMetrics {
  readonly logicalWork: number;
  readonly workUnit: "pages_8kb" | "bytes_scanned" | "rows_scanned";
  readonly execMs: number;
  readonly diskSpill: boolean;
  readonly planWarnings: readonly PlanWarning[];
}

// Each DbId is its own database on this server. Adapters swap the URL path to reach it.
export type DialectConnectionConfig = { readonly adminUrl: string; readonly readOnlyUrl: string };

type DbResult<T> = Promise<Result<T, DbError>>;

export interface DialectAdapter {
  readonly dialect: DialectId;
  parseAndValidateSelect(sql: string): Promise<Result<SqlAstInfo, SqlRejection>>;
  introspectSchema(dbId: DbId): Promise<SchemaCatalog>;
  executeReadOnly(dbId: DbId, sql: string, caps: ExecCaps): DbResult<QueryResult>;
  explainOnly(dbId: DbId, sql: string, timeoutMs: number): DbResult<ExplainResult>;
  profileEfficiency(dbId: DbId, sql: string, options: ProfileOptions): DbResult<WorkMetrics>;
  evalOnSyntheticInstance(
    instance: SyntheticInstance,
    sqls: readonly string[],
    timeoutMs: number,
  ): DbResult<readonly Result<CanonicalTable, DbError>[]>;
  close(): Promise<void>;
}

export type DialectFactory = (config: DialectConnectionConfig) => Promise<DialectAdapter>;

// Only prepare uses this. buildDatabase drops and recreates dbId, runs each script file in order,
// then grants bench_ro read access and freezes planner statistics.
export interface DatabaseAdmin {
  buildDatabase(dbId: DbId, scriptPaths: readonly string[], timeoutMs: number): DbResult<void>;
  close(): Promise<void>;
}

// The five token buckets are disjoint: outputTokens excludes reasoning and uncachedInputTokens
// excludes cache reads and writes, whatever the provider's own usage fields overlap.
export interface ModelTokenUsage {
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  // cacheWriteTokens counts 5-minute cache writes. One-hour writes cost more, so they count apart.
  readonly cacheWriteTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly reasoningTokens: number;
  readonly outputTokens: number;
  readonly requestCount: number;
}

export type UsageByModel = Readonly<Record<string, ModelTokenUsage>>;
export type ProviderKeys = Readonly<Partial<Record<ProviderId, string>>>;

export type GateSqlRequest = { readonly sql: string };

type TrialDenial = "unknown_trial" | "trial_sealed" | "budget_exhausted" | "mode_forbidden";
export interface GateError {
  readonly code:
    TrialDenial | "bad_request" | "sql_rejected" | "db_error" | "timeout" | "gateway_fault";
  readonly message: string;
}

export type GateResponse<T> = Result<T, GateError>;

// A null cell is SQL NULL, which a plain string cell could not tell apart from the text 'NULL'.
export interface GateQueryData {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly truncated: boolean;
  readonly execMs: number;
  readonly queriesRemaining: number;
}

export type GateSubmitData = { readonly sealedAtNs: string };

export interface TrialRegistration {
  readonly token: TrialToken;
  readonly dbId: DbId;
  readonly dialect: DialectId;
  readonly accessMode: AccessMode;
  readonly allowedModels: readonly string[];
  readonly queryBudget: number;
}

export interface DbCallEntry {
  readonly offsetMs: number;
  readonly endpoint: "query" | "explain" | "submit";
  readonly sql: string;
  readonly execMs: number;
  readonly rowCount: number | null;
  readonly error: GateError | null;
}

export type Submission =
  { readonly kind: "sealed" | "answer_file"; readonly sql: string } | { readonly kind: "none" };

export interface TaintReason {
  readonly kind: "unauthorized_model" | "blocked_egress";
  readonly detail: string;
}

// ttfqMs runs from registration to the seal, or to process exit when the agent never sealed.
export interface TrialLedger {
  readonly usageByModel: UsageByModel;
  readonly trajectory: readonly DbCallEntry[];
  readonly ttfsMs: number | null;
  readonly ttfqMs: number;
  readonly llmNetworkMs: number;
  readonly dbExecMs: number;
  readonly submission: Submission;
  readonly taintReasons: readonly TaintReason[];
}

export type TrialExit = { readonly exitedAtNs: bigint; readonly answerFileSql: string | null };

// registerTrial starts the trial clock, so call it after staging and right before the agent runs.
export interface TrialGatewayPort {
  registerTrial(registration: TrialRegistration, onSealed: () => void): void;
  finalizeTrial(token: TrialToken, exit: TrialExit): Promise<TrialLedger>;
}

export type Clock = { nowNs(): bigint };

export type FetchFn = (request: Request) => Promise<Response>;

export type CliHarnessId =
  "claude-code" | "codex" | "gemini-cli" | "grok-cli" | "pi" | "agy" | "hermes";
export type HarnessId = CliHarnessId | "api-agent" | `cmd:${string}`;

export type McpServerSpec =
  | { readonly transport: "http"; readonly url: string }
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly env: StringMap;
    };

export interface AugmentationProfile {
  readonly name: string;
  readonly description: string;
  readonly skills: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerSpec>>;
  readonly instructionsFile: string | null;
  readonly plugins: Readonly<Partial<Record<HarnessId, readonly string[]>>>;
  readonly extraBinaries: readonly string[];
}

export type StagedFile =
  | { readonly kind: "inline"; readonly guestPath: string; readonly content: string }
  | { readonly kind: "host_path"; readonly guestPath: string; readonly hostPath: string };

export interface AugmentationRequest {
  readonly profile: AugmentationProfile;
  readonly preset: AgentPreset;
  readonly token: TrialToken;
  readonly gatewayPort: number;
}

// files, extraArgs and extraEnv serve CLI harnesses inside the sandbox. skillDirs, mcpServers
// and instructions serve the in-process api-agent, with placeholders already resolved.
export interface MaterializedAugmentation {
  readonly profile: string;
  readonly digestSha256: string;
  readonly files: readonly StagedFile[];
  readonly extraArgs: readonly string[];
  readonly extraEnv: StringMap;
  readonly skillDirs: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerSpec>>;
  readonly instructions: string | null;
}

export type AugmentationMaterializer = (
  request: AugmentationRequest,
) => Promise<MaterializedAugmentation>;

export interface SandboxSpec {
  readonly name: string;
  readonly template: string;
  readonly gatewayPort: number;
}

export type SandboxHandle = { readonly name: string };

export interface SandboxCommand {
  readonly argv: readonly string[];
  readonly env: StringMap;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly stdout: (chunk: Uint8Array) => void;
  readonly stderr: (chunk: Uint8Array) => void;
}

export type ExecOutcome =
  | { readonly kind: "exited"; readonly exitCode: number }
  | { readonly kind: "timed_out" | "aborted" };

export interface SandboxRunner {
  create(spec: SandboxSpec): Promise<SandboxHandle>;
  copyIn(sandbox: SandboxHandle, files: readonly StagedFile[]): Promise<void>;
  exec(sandbox: SandboxHandle, command: SandboxCommand): Promise<ExecOutcome>;
  extractFile(sandbox: SandboxHandle, guestPath: string): Promise<string | null>;
  destroy(sandbox: SandboxHandle): Promise<void>;
}

export type ApiStyle = "openai-chat" | "openai-responses" | "anthropic-messages" | "gemini";

export type HarnessSpec =
  | { readonly kind: "cli"; readonly id: CliHarnessId }
  | { readonly kind: "api-agent"; readonly apiStyle: ApiStyle; readonly maxTurns: number }
  | {
      readonly kind: "cmd";
      readonly binary: string;
      readonly argsTemplate: readonly string[];
      readonly rawEnv: StringMap;
      readonly skillDir: string | null;
      readonly mcpConfigTemplate: string | null;
    };

export interface AgentPreset {
  readonly name: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly allowedModels: readonly string[];
  readonly harness: HarnessSpec;
}

export interface TrialContext {
  readonly token: TrialToken;
  readonly preset: AgentPreset;
  readonly prompt: string;
  readonly accessMode: AccessMode;
  readonly augmentation: MaterializedAugmentation;
  readonly sandbox: SandboxHandle;
  readonly gatewayPort: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export interface HarnessExitInfo {
  readonly outcome: ExecOutcome;
  readonly cliReportedUsage: UsageByModel | null;
}

export type AgentHarness = { runTrial(ctx: TrialContext): Promise<HarnessExitInfo> };

export type TaskSource = { readonly repo: string; readonly path: string; readonly id: string };

export interface TaskSpec {
  readonly id: TaskId;
  readonly track: TrackId;
  readonly dbId: DbId;
  readonly dialect: DialectId;
  readonly question: string;
  readonly evidence: string | null;
  readonly goldSql: readonly [string, ...string[]];
  readonly baselineSql: string | null;
  readonly difficulty: Difficulty;
  readonly featureTags: readonly SqlFeatureTag[];
  readonly efficiencyEligible: boolean;
  readonly profiles: readonly ExecutionProfile[];
  readonly source: TaskSource;
}

export type TaskManifest = { readonly digestSha256: string; readonly tasks: readonly TaskSpec[] };

export type TrialCost =
  | { readonly kind: "priced"; readonly usd: number }
  | { readonly kind: "unpriced"; readonly models: readonly string[] };

export type CostFn = (usageByModel: UsageByModel) => TrialCost;

export interface TrialKey {
  readonly runId: RunId;
  readonly taskId: TaskId;
  readonly agent: string;
  readonly augmentation: string;
}

export interface TrialRecord extends TrialKey {
  readonly statsProvenance: StatsProvenance;
  readonly startedAtIso: string;
  readonly exit: HarnessExitInfo;
  readonly ledger: TrialLedger;
  readonly cost: TrialCost;
}

export type MismatchCategory =
  "row_count_mismatch" | "duplicate_rows" | "column_mismatch" | "order_mismatch" | "value_mismatch";

export interface CounterexampleWitness {
  readonly instance: SyntheticInstance;
  readonly gold: CanonicalTable;
  readonly candidate: Result<CanonicalTable, DbError>;
}

type AuditFailure =
  "hardcoded_literal" | "no_base_table" | "baseline_unchanged" | "environment_read";

// Each stage is the last funnel step the submission passed, and it admits only its own errors.
// unchecked is a strict match that the counterexample check could not judge, so it is not verified.
export type Correctness =
  | { readonly stage: "none"; readonly error: "no_submission" | "parse_rejected" }
  | { readonly stage: "submitted"; readonly error: "exec_error" | "timeout" }
  | { readonly stage: "exec_valid"; readonly error: MismatchCategory; readonly relaxedEx: boolean }
  | { readonly stage: "strict_ex"; readonly error: AuditFailure | "unchecked" }
  | {
      readonly stage: "strict_ex";
      readonly error: "coincidental_fp";
      readonly witness: CounterexampleWitness;
    }
  | { readonly stage: "verified_ex" };

export type ErrorCategory = Exclude<Correctness, { readonly stage: "verified_ex" }>["error"];

export type EfficiencyGrade =
  | { readonly kind: "ineligible" | "unverified" }
  | { readonly kind: "profile_failed"; readonly error: DbError }
  | {
      readonly kind: "profiled";
      readonly work: WorkMetrics;
      readonly goldWork: WorkMetrics;
      readonly baselineWork: WorkMetrics | null;
      readonly poolBestLogicalWork: number;
      readonly poolBestExecMs: number;
      readonly bufferScore: number;
      readonly timeScore: number;
      readonly mostEfficient: boolean;
    };

export interface GradeRecord extends TrialKey {
  readonly track: TrackId;
  readonly difficulty: Difficulty;
  readonly featureTags: readonly SqlFeatureTag[];
  readonly correctness: Correctness;
  readonly detail: string | null;
  readonly efficiency: EfficiencyGrade;
}

export interface RunConfigSnapshot {
  readonly runId: RunId;
  readonly startedAtIso: string;
  readonly executionProfile: ExecutionProfile;
  readonly accessMode: AccessMode;
  readonly augmentation: { readonly profile: string; readonly digestSha256: string };
  readonly agents: readonly AgentPreset[];
  readonly manifestSha256: string;
  readonly pricingSha256: string;
  readonly sbxVersion: string;
  readonly templateDigest: string;
  readonly harnessVersions: StringMap;
  readonly dbSettings: StringMap;
}
