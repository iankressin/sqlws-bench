import type { RunId } from "./ids.ts";
import type { ExecutionProfile } from "./task.ts";
import type { AccessMode } from "../types.ts";
import type { AnthropicCredential } from "./gateway.ts";
import type { AgentPreset } from "./harness.ts";
import type { TrialCost } from "./trial.ts";
import type { UsageByModel } from "./usage.ts";

export type CostFn = (usageByModel: UsageByModel) => TrialCost;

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
  readonly harnessVersions: Readonly<Record<string, string>>;
  readonly dbSettings: Readonly<Record<string, string>>;
  readonly anthropicCredential: AnthropicCredential["kind"] | null;
}
