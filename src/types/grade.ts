import type { CanonicalTable } from "./canonical.ts";
import type { Result } from "./result.ts";
import type { SyntheticInstance } from "./schema.ts";
import type { SqlFeatureTag } from "./sql-ast.ts";
import type { DbError, WorkMetrics } from "./dialect.ts";
import type { Difficulty, TrackId } from "../types.ts";
import type { TrialKey } from "./trial.ts";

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
