import type { RunId, TaskId } from "./ids.ts";
import type { TrialLedger } from "./ledger.ts";
import type { ExecOutcome } from "./sandbox.ts";
import type { UsageByModel } from "./usage.ts";

export type StatsProvenance = "wire_verified" | "cli_stream_unverified";

export interface HarnessExitInfo {
  readonly outcome: ExecOutcome;
  readonly cliReportedUsage: UsageByModel | null;
}

export type TrialCost =
  | { readonly kind: "priced"; readonly usd: number }
  | { readonly kind: "unpriced"; readonly models: readonly string[] };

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

// JSON keeps the fields apart, so no agent or augmentation name can run into the next field.
export const trialKeyText = (key: TrialKey): string =>
  JSON.stringify([key.runId, key.taskId, key.agent, key.augmentation]);

// The grader keeps a tainted trial out of the efficiency pool and the report charges it as a
// failure, so both read this one rule.
export const isTainted = (trial: TrialRecord): boolean => trial.ledger.taintReasons.length > 0;
