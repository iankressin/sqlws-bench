import type { TrialKey, TrialRecord } from "../types.ts";

// JSON keeps the fields apart, so no agent or augmentation name can run into the next field.
export const trialKeyText = (key: TrialKey): string =>
  JSON.stringify([key.runId, key.taskId, key.agent, key.augmentation]);

// The grader keeps a tainted trial out of the efficiency pool and the report charges it as a
// failure, so both read this one rule.
export const isTainted = (trial: TrialRecord): boolean => trial.ledger.taintReasons.length > 0;
