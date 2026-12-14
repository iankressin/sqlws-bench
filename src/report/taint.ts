import { isTainted, type TrialRecord } from "../types/trial.ts";
import type { Correctness, EfficiencyGrade, GradeRecord } from "../types/grade.ts";

type Graded = { readonly trial: TrialRecord; readonly grade: GradeRecord };

export const TAINTED = "tainted";
const NO_STAGE: Correctness = { stage: "none", error: "no_submission" };
const UNVERIFIED: EfficiencyGrade = { kind: "unverified" };

// The agent chooses which trials to taint, so dropping them would shrink its denominators. A
// tainted trial instead counts as a failure: no funnel stage, 0 where efficiency was eligible.
export function charged(graded: Graded): Graded {
  const { trial, grade } = graded;
  if (!isTainted(trial)) return graded;
  const efficiency = grade.efficiency.kind === "ineligible" ? grade.efficiency : UNVERIFIED;
  return { trial, grade: { ...grade, correctness: NO_STAGE, efficiency } };
}
