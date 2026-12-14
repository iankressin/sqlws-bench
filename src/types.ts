type Brand<T, B extends string> = T & { readonly __brand: B };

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
  // A few real values of a text column too varied for enumValues, in the table's own order.
  readonly samples?: readonly string[];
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

// The grader cancels a submitted query after this long, so prepare holds the fastest gold to it.
export const SUBMISSION_EXEC_TIMEOUT_MS = 30_000;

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
  // The instance loads into a copy of dbId, so its tables can use that database's types.
  evalOnSyntheticInstance(
    dbId: DbId,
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

export type Clock = { nowNs(): bigint };

export type FetchFn = (request: Request) => Promise<Response>;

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
