import type { CanonicalTable } from "./types/canonical.ts";
import type { DbId, TaskId } from "./types/ids.ts";
import type { Result } from "./types/result.ts";
import type { SchemaCatalog, SyntheticInstance } from "./types/schema.ts";
import type { SqlAstInfo, SqlFeatureTag, SqlRejection } from "./types/sql-ast.ts";

export type DialectId = "postgres";
export type TrackId = "functional" | "dirty_schema" | "warehouse" | "optimize";
export type ExecutionProfile = "smoke" | "core" | "full";
export type AccessMode = "live-db" | "schema-only";
export type StatsProvenance = "wire_verified" | "cli_stream_unverified";
export type ProviderId = "anthropic" | "openai" | "xai" | "gemini" | "moonshot" | "openrouter";
export type Difficulty = "simple" | "moderate" | "hard";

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
