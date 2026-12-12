import type * as T from "../types.ts";

type Graded = { readonly trial: T.TrialRecord; readonly grade: T.GradeRecord };

export const TAINTED = "tainted";
const NO_STAGE: T.Correctness = { stage: "none", error: "no_submission" };
const UNVERIFIED: T.EfficiencyGrade = { kind: "unverified" };

export function isTainted(trial: T.TrialRecord): boolean {
  return trial.ledger.taintReasons.length > 0;
}

// The agent chooses which trials to taint, so dropping them would shrink its denominators. A
// tainted trial instead counts as a failure: no funnel stage, 0 where efficiency was eligible.
export function charged(graded: Graded): Graded {
  const { trial, grade } = graded;
  if (!isTainted(trial)) return graded;
  const efficiency = grade.efficiency.kind === "ineligible" ? grade.efficiency : UNVERIFIED;
  return { trial, grade: { ...grade, correctness: NO_STAGE, efficiency } };
}
