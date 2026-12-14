import type { DialectId } from "./types/dialect.ts";
import type { DbId, TaskId } from "./types/ids.ts";
import type { SqlFeatureTag } from "./types/sql-ast.ts";

export type TrackId = "functional" | "dirty_schema" | "warehouse" | "optimize";
export type ExecutionProfile = "smoke" | "core" | "full";
export type AccessMode = "live-db" | "schema-only";
export type StatsProvenance = "wire_verified" | "cli_stream_unverified";
export type ProviderId = "anthropic" | "openai" | "xai" | "gemini" | "moonshot" | "openrouter";
export type Difficulty = "simple" | "moderate" | "hard";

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
