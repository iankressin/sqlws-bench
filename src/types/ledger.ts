import type { UsageByModel } from "./usage.ts";

type TrialDenial = "unknown_trial" | "trial_sealed" | "budget_exhausted" | "mode_forbidden";
export interface GateError {
  readonly code:
    TrialDenial | "bad_request" | "sql_rejected" | "db_error" | "timeout" | "gateway_fault";
  readonly message: string;
}

export type GateEndpoint = "query" | "explain" | "submit";

export interface DbCallEntry {
  readonly offsetMs: number;
  readonly endpoint: GateEndpoint;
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
