import { buildReportStats, type GradedTrial, type ReportStats } from "../src/report/stats.ts";
import type { CanonicalTable } from "../src/types/canonical.ts";
import { isRunId, isTaskId } from "../src/types/ids.ts";
import type { SqlFeatureTag } from "../src/types/sql-ast.ts";
import type { WorkMetrics } from "../src/types/dialect.ts";
import type { TrackId } from "../src/types/task.ts";
import type * as T from "../src/types.ts";
import type { AgentPreset, HarnessSpec } from "../src/types/harness.ts";
import type { RunConfigSnapshot } from "../src/types/run.ts";
import type { Correctness, EfficiencyGrade, GradeRecord } from "../src/types/grade.ts";
import type { TaintReason, TrialLedger } from "../src/types/ledger.ts";
import type { HarnessExitInfo, TrialCost, TrialRecord } from "../src/types/trial.ts";

export function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const RUN = brand(isRunId, "2026-12-11T10-00-00Z-smoke-raw");
const EMPTY: CanonicalTable = { columns: [], rows: [] };
export const VERIFIED: Correctness = { stage: "verified_ex" };
export const COINCIDENTAL: Correctness = {
  stage: "strict_ex",
  error: "coincidental_fp",
  witness: { instance: [], gold: EMPTY, candidate: { ok: true, value: EMPTY } },
};
export const HARDCODED: Correctness = { stage: "strict_ex", error: "hardcoded_literal" };
export const RELAXED: Correctness = {
  stage: "exec_valid",
  error: "column_mismatch",
  relaxedEx: true,
};
export const DUPLICATES: Correctness = {
  stage: "exec_valid",
  error: "duplicate_rows",
  relaxedEx: false,
};
export const EXEC_ERROR: Correctness = { stage: "submitted", error: "exec_error" };
export const NO_SUBMISSION: Correctness = { stage: "none", error: "no_submission" };

type Profiled = Extract<EfficiencyGrade, { readonly kind: "profiled" }>;

interface Spec {
  readonly agent: string;
  readonly aug: string;
  readonly task: string;
  readonly track: TrackId;
  readonly tags: readonly SqlFeatureTag[];
  readonly correctness: Correctness;
  readonly efficiency: EfficiencyGrade;
  readonly cost: TrialCost;
  readonly ttfqMs: number;
  readonly ttfsMs: number | null;
  readonly provenance: T.StatsProvenance;
  readonly sql: string;
  readonly detail: string | null;
  readonly taint: readonly TaintReason[];
}

const DEFAULTS: Spec = {
  agent: "claude",
  aug: "raw",
  task: "t1",
  track: "functional",
  tags: [],
  correctness: VERIFIED,
  efficiency: { kind: "ineligible" },
  cost: { kind: "priced", usd: 0.01 },
  ttfqMs: 1_000,
  ttfsMs: 500,
  provenance: "wire_verified",
  sql: "SELECT 1",
  detail: null,
  taint: [],
};

export function graded(overrides: Partial<Spec>): GradedTrial {
  const spec = { ...DEFAULTS, ...overrides };
  const taskId = brand(isTaskId, spec.task);
  const key = { runId: RUN, taskId, agent: spec.agent, augmentation: spec.aug };
  const ledger: TrialLedger = {
    usageByModel: {},
    trajectory: [],
    ttfsMs: spec.ttfsMs,
    ttfqMs: spec.ttfqMs,
    llmNetworkMs: 400,
    dbExecMs: 100,
    submission: { kind: "sealed", sql: spec.sql },
    taintReasons: spec.taint,
  };
  const exit: HarnessExitInfo = {
    outcome: { kind: "exited", exitCode: 0 },
    cliReportedUsage: null,
  };
  const startedAtIso = "2026-12-11T10:00:00Z";
  const { provenance: statsProvenance, cost, track, tags: featureTags, correctness } = spec;
  const { detail, efficiency } = spec;
  return {
    trial: { ...key, statsProvenance, startedAtIso, exit, ledger, cost },
    grade: { ...key, track, difficulty: "simple", featureTags, correctness, detail, efficiency },
  };
}

export function work(logicalWork: number): WorkMetrics {
  return { logicalWork, workUnit: "pages_8kb", execMs: 1, diskSpill: false, planWarnings: [] };
}

export function profiled(pages: number, score: number, extra: Partial<Profiled> = {}): Profiled {
  const base: Profiled = {
    kind: "profiled",
    work: work(pages),
    goldWork: work(20),
    baselineWork: null,
    poolBestLogicalWork: 10,
    poolBestExecMs: 1,
    bufferScore: score,
    timeScore: score,
    mostEfficient: false,
  };
  return { ...base, ...extra };
}

function preset(name: string, model: string, harness: HarnessSpec): AgentPreset {
  return { name, provider: "anthropic", model, allowedModels: [model], harness };
}

const API = { kind: "api-agent", apiStyle: "anthropic-messages" } as const;
export const CONFIG: RunConfigSnapshot = {
  runId: RUN,
  startedAtIso: "2026-12-11T10:00:00Z",
  executionProfile: "smoke",
  accessMode: "live-db",
  augmentation: { profile: "raw", digestSha256: "a".repeat(64) },
  agents: [
    preset("claude-code", "sonnet", { kind: "cli", id: "claude-code" }),
    preset("claude", "sonnet", { ...API, maxTurns: 30 }),
    preset("claude-oneshot", "sonnet", { ...API, maxTurns: 1 }),
    preset("codex", "gpt", { kind: "cli", id: "codex" }),
  ],
  manifestSha256: "b".repeat(64),
  pricingSha256: "c".repeat(64),
  sbxVersion: "0.9.0",
  templateDigest: "sha256:dd",
  harnessVersions: { "claude-code": "2.0.0" },
  dbSettings: { jit: "off" },
  anthropicCredential: "api_key",
};

export function joined(
  trials: readonly TrialRecord[],
  grades: readonly GradeRecord[],
  config = CONFIG,
): ReportStats {
  const result = buildReportStats([config], trials, grades);
  if (!result.ok) throw new Error(`unexpected input error: ${result.error.kind}`);
  return result.value;
}

export function report(rows: readonly GradedTrial[], config = CONFIG): ReportStats {
  return joined(
    rows.map((row) => row.trial),
    rows.map((row) => row.grade),
    config,
  );
}

export function summaryOf(rows: readonly GradedTrial[], label = "claude@raw") {
  const stats = report(rows);
  const entry = [...stats.leaderboard, ...stats.unverified].find((e) => e.label === label);
  if (entry === undefined) throw new Error(`no entry ${label}`);
  return entry.summary;
}

export function section(markdown: string, title: string): string {
  const start = markdown.indexOf(`## ${title}\n`);
  if (start < 0) throw new Error(`missing section ${title}`);
  const end = markdown.indexOf("\n## ", start + 1);
  return markdown.slice(start, end < 0 ? undefined : end);
}

export function cell(markdown: string, title: string, rowLabel: string, column: string): string {
  const lines = section(markdown, title).split("\n");
  const split = (line: string | undefined): string[] => (line ?? "").slice(2, -2).split(" | ");
  const header = split(lines.find((line) => line.startsWith("| ")));
  const row = split(lines.find((line) => line.startsWith(`| ${rowLabel} |`)));
  return row[header.indexOf(column)] ?? `no cell ${rowLabel}/${column}`;
}
