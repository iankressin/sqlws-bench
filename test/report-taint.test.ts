import { expect, test } from "bun:test";
import { renderMarkdown } from "../src/report/markdown.ts";
import { buildReportStats, type GradedTrial, type ReportStats } from "../src/report/stats.ts";
import { isRunId, isTaskId } from "../src/types/ids.ts";
import type { WorkMetrics } from "../src/types/dialect.ts";
import type { TrackId } from "../src/types/task.ts";
import type { RunConfigSnapshot } from "../src/types/run.ts";
import type { Correctness, EfficiencyGrade, GradeRecord } from "../src/types/grade.ts";
import type { TaintReason, TrialLedger } from "../src/types/ledger.ts";
import type { TrialRecord } from "../src/types/trial.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const RUN = brand(isRunId, "2026-12-11T10-00-00Z-smoke-raw");
const VERIFIED: Correctness = { stage: "verified_ex" };
const EXEC_ERROR: Correctness = { stage: "submitted", error: "exec_error" };
const EGRESS: TaintReason = { kind: "blocked_egress", detail: "example.com:443" };
const FORGED: TaintReason = { kind: "unauthorized_model", detail: "request for opus" };
const LEADERBOARD = "Main leaderboard (wire_verified)";
const CONFIG: RunConfigSnapshot = {
  runId: RUN,
  startedAtIso: "2026-12-11T10:00:00Z",
  executionProfile: "smoke",
  accessMode: "live-db",
  augmentation: { profile: "raw", digestSha256: "a".repeat(64) },
  agents: [],
  manifestSha256: "b".repeat(64),
  pricingSha256: "c".repeat(64),
  sbxVersion: "0.9.0",
  templateDigest: "sha256:dd",
  harnessVersions: {},
  dbSettings: {},
  anthropicCredential: null,
};

interface Spec {
  readonly agent: string;
  readonly task: string;
  readonly track?: TrackId;
  readonly correctness: Correctness;
  readonly efficiency?: EfficiencyGrade;
  readonly taint?: readonly TaintReason[];
}

function graded(spec: Spec): GradedTrial {
  const key = { runId: RUN, taskId: brand(isTaskId, spec.task), agent: spec.agent };
  const keyed = { ...key, augmentation: "raw" };
  const ledger: TrialLedger = {
    usageByModel: {},
    trajectory: [],
    ttfsMs: 500,
    ttfqMs: 1_000,
    llmNetworkMs: 400,
    dbExecMs: 100,
    submission: { kind: "sealed", sql: "SELECT 1" },
    taintReasons: spec.taint ?? [],
  };
  const trial: TrialRecord = {
    ...keyed,
    statsProvenance: "wire_verified",
    startedAtIso: CONFIG.startedAtIso,
    exit: { outcome: { kind: "exited", exitCode: 0 }, cliReportedUsage: null },
    ledger,
    cost: { kind: "priced", usd: 0.01 },
  };
  const grade: GradeRecord = {
    ...keyed,
    track: spec.track ?? "functional",
    difficulty: "simple",
    featureTags: [],
    correctness: spec.correctness,
    detail: null,
    efficiency: spec.efficiency ?? { kind: "ineligible" },
  };
  return { trial, grade };
}

function report(rows: readonly GradedTrial[]): ReportStats {
  const result = buildReportStats(
    [CONFIG],
    rows.map((row) => row.trial),
    rows.map((row) => row.grade),
  );
  if (!result.ok) throw new Error(`unexpected input error: ${result.error.kind}`);
  return result.value;
}

function cell(markdown: string, title: string, rowLabel: string, column: string): string {
  const start = markdown.indexOf(`## ${title}\n`);
  const end = markdown.indexOf("\n## ", start + 1);
  const lines = markdown.slice(start, end < 0 ? undefined : end).split("\n");
  const split = (line: string | undefined): string[] => (line ?? "").slice(2, -2).split(" | ");
  const header = split(lines.find((line) => line.startsWith("| ")));
  const row = split(lines.find((line) => line.startsWith(`| ${rowLabel} |`)));
  return row[header.indexOf(column)] ?? `no cell ${rowLabel}/${column}`;
}

function profiled(score: number, extra: { mostEfficient: boolean; baselinePages: number | null }) {
  const work = (logicalWork: number): WorkMetrics => ({
    logicalWork,
    workUnit: "pages_8kb",
    execMs: 1,
    diskSpill: false,
    planWarnings: [],
  });
  const { mostEfficient, baselinePages } = extra;
  return {
    kind: "profiled",
    work: work(10),
    goldWork: work(20),
    baselineWork: baselinePages === null ? null : work(baselinePages),
    poolBestLogicalWork: 10,
    poolBestExecMs: 1,
    bufferScore: score,
    timeScore: score,
    mostEfficient,
  } as const;
}

test("tainting its own failures leaves an agent at 4 of 10, beside an honest 4 of 10", () => {
  const tenTasks = (agent: string, taintFailures: boolean): GradedTrial[] =>
    Array.from({ length: 10 }, (_, i) =>
      graded({
        agent,
        task: `t${i}`,
        correctness: i < 4 ? VERIFIED : EXEC_ERROR,
        taint: i >= 4 && taintFailures ? [EGRESS] : [],
      }),
    );
  const stats = report([...tenTasks("honest", false), ...tenTasks("self_tainter", true)]);
  const markdown = renderMarkdown(stats);
  const shown = ["honest@raw", "self_tainter@raw"].map((label) =>
    ["Trials", "Verified EX %"].map((column) => cell(markdown, LEADERBOARD, label, column)),
  );
  expect(shown).toEqual([
    ["10", "40.0"],
    ["10", "40.0"],
  ]);
  expect(cell(markdown, "Run", "Tainted trials", "Value")).toBe("6");
});

test("a tainted trial graded verified earns no correctness, efficiency or speedup credit", () => {
  const solved = profiled(80, { mostEfficient: false, baselinePages: null });
  const forged = profiled(100, { mostEfficient: true, baselinePages: 400 });
  const rows = [
    graded({ agent: "forger", task: "f1", correctness: VERIFIED, efficiency: solved }),
    graded({
      agent: "forger",
      task: "o1",
      track: "optimize",
      correctness: VERIFIED,
      efficiency: forged,
      taint: [FORGED, EGRESS],
    }),
    graded({
      agent: "rival",
      task: "o1",
      track: "optimize",
      correctness: VERIFIED,
      efficiency: solved,
    }),
  ];
  const stats = report(rows);
  const forger = stats.leaderboard.find((entry) => entry.label === "forger@raw")?.summary;
  expect(forger).toMatchObject({
    trialCount: 2,
    verifiedExRate: 0.5,
    strictExRate: 0.5,
    relaxedExRate: 0.5,
    execValidRate: 0.5,
    bufferEfficiencyScore: 40,
    mostEfficientRate: 0,
    beatsGoldRate: 0.5,
    track4GeomeanSpeedup: 1,
    cost: { kind: "priced", totalCostUsd: 0.02, costPerVerifiedQueryUsd: 0.02 },
  });
  expect(stats.workRatios.rows.flatMap((row) => row.cells)).toEqual([null, null, null, null]);
  const markdown = renderMarkdown(stats);
  expect(cell(markdown, "Trials by error category", "forger@raw", "tainted")).toBe("1");
  const reasons = "unauthorized_model: request for opus; blocked_egress: example.com:443";
  expect(cell(markdown, "Tainted trials", "forger@raw", "Reasons")).toBe(reasons);
});
