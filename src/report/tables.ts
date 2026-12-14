import {
  entryLabel,
  type CohortCost,
  type DeltaRow,
  type Entry,
  type GradedTrial,
  type Grid,
  type ReportStats,
  type Summary,
  type WorkRatio,
} from "./stats.ts";

const NOT_AVAILABLE = "n/a";
export const PERCENT_PER_RATE = 100;
export const SECONDS_PER_MS = 0.001;
const MAX_TRIAL_CELL_CHARS = 4_000;

export interface ReportTable {
  readonly id: string;
  readonly title: string;
  readonly note: string | null;
  readonly columns: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

type TableHead = Pick<ReportTable, "id" | "title" | "note">;

// A string reading says why no number exists, such as n/a or an unpriced trial count.
type Reading = number | string;

interface Metric {
  readonly title: string;
  readonly read: (summary: Summary) => Reading;
  readonly scale: number;
  readonly digits: number;
}

const NOTE_VERIFIED_CELL = "Cells show Verified EX % (trials).";
// A subscription token bills no tokens, so a cost there prices the same calls at API rates.
const NOTE_SUBSCRIPTION =
  "Anthropic model costs from a run on a Claude subscription are estimates at API prices, not money spent.";
const NOTE_DELTA_CELL = "Cells read baseline to compared (change).";

const HEADS = {
  run: { id: "run", title: "Run", note: null },
  leaderboard: {
    id: "leaderboard",
    title: "Main leaderboard (wire_verified)",
    note: "Entries whose every trial was wire verified, ranked by Verified EX %. Rates divide by all graded trials, and each tainted trial counts as a failed trial. Efficiency scores average the efficiency-eligible trials and score each one that failed verification or profiling as 0. Medians use the nearest-rank method.",
  },
  unverified: {
    id: "unverified",
    title: "Unverified entries (cli_stream_unverified)",
    note: "Entries with at least one trial whose LLM traffic bypassed the wire proxy. Their tokens and costs are self-reported, so they stay out of the main leaderboard.",
  },
  tainted: {
    id: "tainted",
    title: "Tainted trials",
    note: "The gateway recorded a rule break in each of these trials. Every leaderboard, delta and breakdown counts each one as a failed trial of its agent, whatever its graded stage, and no efficiency score, cost per verified query or work ratio credits it.",
  },
  detail: {
    id: "detail",
    title: "Secondary metrics",
    note: "p90 uses the nearest-rank method. TTFS counts only trials that ran SQL.",
  },
  unpriced: {
    id: "unpriced",
    title: "Unpriced trials",
    note: "These trials called models with no pricing.toml row. An entry with any unpriced trial shows no cost figures instead of counting those trials as $0.",
  },
  augmentationDeltas: {
    id: "augmentation-deltas",
    title: "Raw vs augmented",
    note: `Each agent under an augmentation profile against the same agent under raw, over the tasks both ran. ${NOTE_DELTA_CELL}`,
  },
  harnessDeltas: {
    id: "harness-deltas",
    title: "CLI harness vs api-agent and oneshot",
    note: `Each CLI harness against an api-agent or oneshot preset on the same model and augmentation, over the tasks both ran. ${NOTE_DELTA_CELL}`,
  },
  track: { id: "by-track", title: "Verified EX % by track", note: NOTE_VERIFIED_CELL },
  difficulty: {
    id: "by-difficulty",
    title: "Verified EX % by difficulty",
    note: NOTE_VERIFIED_CELL,
  },
  featureTag: {
    id: "by-feature-tag",
    title: "Verified EX % by SQL feature tag",
    note: NOTE_VERIFIED_CELL,
  },
  errorCategory: {
    id: "by-error-category",
    title: "Trials by error category",
    note: "Each trial counts under the funnel error that stopped it, and each tainted trial under tainted. Verified trials have no error.",
  },
  workRatios: {
    id: "work-ratios",
    title: "Head-to-head work ratio",
    note: "Geometric mean of row pages over column pages on tasks both entries solved and profiled, with the shared task count in parentheses. Below 1 means the row entry touched fewer pages.",
  },
  trials: {
    id: "trials",
    title: "Trials",
    note: "One row per graded trial, sorted by run, task, agent and augmentation.",
  },
} satisfies Record<string, TableHead>;

type Priced = Extract<CohortCost, { readonly kind: "priced" }>;

const orNa = (value: number | null): Reading => value ?? NOT_AVAILABLE;

function metric(title: string, read: (s: Summary) => number | null, scale = 1, digits = 1): Metric {
  return { title, read: (summary) => orNa(read(summary)), scale, digits };
}

const rate = (title: string, read: (s: Summary) => number | null): Metric =>
  metric(title, read, PERCENT_PER_RATE);
const seconds = (title: string, read: (s: Summary) => number | null): Metric =>
  metric(title, read, SECONDS_PER_MS, 2);
const usd = (title: string, pick: (priced: Priced) => number | null): Metric => ({
  title,
  read: ({ cost }) =>
    cost.kind === "unpriced" ? `unpriced (${cost.unpricedTrials})` : orNa(pick(cost)),
  scale: 1,
  digits: 4,
});

const VERIFIED_EX = rate("Verified EX %", (s) => s.verifiedExRate);
const STRICT_EX = rate("Strict EX %", (s) => s.strictExRate);
const BUFFER_EFF = metric("Buffer Eff (0-100)", (s) => s.bufferEfficiencyScore);
const MEDIAN_TTFQ = seconds("Median TTFQ (s)", (s) => s.p50TtfqMs);
const MEAN_COST = usd("Mean Cost ($)", (priced) => priced.meanCostUsd);

const LEADERBOARD_METRICS: readonly Metric[] = [
  VERIFIED_EX,
  STRICT_EX,
  rate("Coincidental FP %", (s) => s.coincidentalFpRate),
  BUFFER_EFF,
  metric("Time Eff (0-100)", (s) => s.timeEfficiencyScore),
  rate("Most-Efficient %", (s) => s.mostEfficientRate),
  metric("Track 4 Geomean Speedup", (s) => s.track4GeomeanSpeedup, 1, 2),
  MEDIAN_TTFQ,
  MEAN_COST,
  usd("Cost / Verified Query ($)", (priced) => priced.costPerVerifiedQueryUsd),
];

const DETAIL_METRICS: readonly Metric[] = [
  rate("Relaxed EX %", (s) => s.relaxedExRate),
  rate("Exec Valid %", (s) => s.execValidRate),
  rate("Beats Gold %", (s) => s.beatsGoldRate),
  seconds("p90 TTFQ (s)", (s) => s.p90TtfqMs),
  seconds("Median TTFS (s)", (s) => s.p50TtfsMs),
  seconds("Mean LLM Network (s)", (s) => s.meanLlmNetworkMs),
  seconds("Mean DB Exec (s)", (s) => s.meanDbExecMs),
  usd("Total Cost ($)", (priced) => priced.totalCostUsd),
];

const DELTA_METRICS: readonly Metric[] = [
  VERIFIED_EX,
  STRICT_EX,
  BUFFER_EFF,
  MEDIAN_TTFQ,
  MEAN_COST,
];

function formatReading(metric: Metric, reading: Reading): string {
  return typeof reading === "string" ? reading : (reading * metric.scale).toFixed(metric.digits);
}

function signed(value: number, digits: number): string {
  const magnitude = Math.abs(value).toFixed(digits);
  return `${value < 0 && Number(magnitude) !== 0 ? "-" : "+"}${magnitude}`;
}

function deltaCell(metric: Metric, row: DeltaRow): string {
  const before = metric.read(row.baselineSummary);
  const after = metric.read(row.comparedSummary);
  const change =
    typeof before === "number" && typeof after === "number"
      ? signed((after - before) * metric.scale, metric.digits)
      : NOT_AVAILABLE;
  return `${formatReading(metric, before)} to ${formatReading(metric, after)} (${change})`;
}

function provenance(summary: Summary): string {
  if (summary.unverifiedTrials === 0) return "wire_verified";
  return `cli_stream_unverified (${summary.unverifiedTrials} of ${summary.trialCount})`;
}

function entryTable(
  head: TableHead,
  entries: readonly Entry[],
  metrics: readonly Metric[],
): ReportTable {
  return {
    ...head,
    columns: ["Agent", "Trials", ...metrics.map((m) => m.title), "Provenance"],
    rows: entries.map(({ label, summary }) => [
      label,
      String(summary.trialCount),
      ...metrics.map((m) => formatReading(m, m.read(summary))),
      provenance(summary),
    ]),
  };
}

function deltaProvenance({ baselineSummary, comparedSummary }: DeltaRow): string {
  const unverified = baselineSummary.unverifiedTrials + comparedSummary.unverifiedTrials;
  const total = baselineSummary.trialCount + comparedSummary.trialCount;
  return unverified === 0 ? "wire_verified" : `cli_stream_unverified (${unverified} of ${total})`;
}

function deltaTable(head: TableHead, groupTitle: string, rows: readonly DeltaRow[]): ReportTable {
  const titles = DELTA_METRICS.map((m) => m.title);
  return {
    ...head,
    columns: [groupTitle, "Baseline", "Compared", "Shared tasks", ...titles, "Provenance"],
    rows: rows.map((row) => [
      row.group,
      row.baseline,
      row.compared,
      String(row.sharedTasks),
      ...DELTA_METRICS.map((m) => deltaCell(m, row)),
      deltaProvenance(row),
    ]),
  };
}

function gridTable<Cell>(
  head: TableHead,
  grid: Grid<Cell>,
  cell: (c: Cell) => string,
): ReportTable {
  return {
    ...head,
    columns: ["Agent", ...grid.columns],
    rows:
      grid.columns.length === 0 ? [] : grid.rows.map((row) => [row.label, ...row.cells.map(cell)]),
  };
}

const verifiedCell = (summary: Summary | null): string =>
  summary === null
    ? NOT_AVAILABLE
    : `${formatReading(VERIFIED_EX, summary.verifiedExRate)} (${summary.trialCount})`;

type RunConfig = ReportStats["configs"][number];

function runTable(stats: ReportStats): ReportTable {
  const { configs } = stats;
  // A field the runs agree on shows once; otherwise each run shows its own value, so a mix stays visible.
  const field = (read: (config: RunConfig) => string): string => {
    const first = read(configs[0]);
    const values = configs.map(read);
    if (values.every((value) => value === first)) return first;
    return configs.map(({ runId }, index) => `${runId}: ${values[index]}`).join("; ");
  };
  const pairs = (prefix: string, read: (config: RunConfig) => Readonly<Record<string, string>>) =>
    [...new Set(configs.flatMap((config) => Object.keys(read(config))))]
      .sort((a, b) => (a < b ? -1 : 1))
      .map((key) => [`${prefix} ${key}`, field((config) => read(config)[key] ?? NOT_AVAILABLE)]);
  return {
    ...HEADS.run,
    columns: ["Field", "Value"],
    rows: [
      ["Run ID", configs[0].runId],
      ["Runs in report", stats.runIds.join(", ")],
      ["Started (UTC)", field((config) => config.startedAtIso)],
      ["Execution profile", field((config) => config.executionProfile)],
      ["Access mode", field((config) => config.accessMode)],
      ["Anthropic credential", field((config) => config.anthropicCredential ?? "none")],
      ["Augmentation", field(({ augmentation: a }) => `${a.profile} (${a.digestSha256})`)],
      ["Manifest SHA-256", field((config) => config.manifestSha256)],
      ["Pricing SHA-256", field((config) => config.pricingSha256)],
      ["sbx version", field((config) => config.sbxVersion)],
      ["Template digest", field((config) => config.templateDigest)],
      ["Tainted trials", String(stats.tainted.length)],
      ...pairs("Harness version", (config) => config.harnessVersions),
      ...pairs("DB setting", (config) => config.dbSettings),
    ],
  };
}

function leaderboardHead({ configs }: ReportStats): TableHead {
  if (!configs.some((config) => config.anthropicCredential === "subscription")) {
    return HEADS.leaderboard;
  }
  return { ...HEADS.leaderboard, note: `${HEADS.leaderboard.note} ${NOTE_SUBSCRIPTION}` };
}

function unpricedTable(entries: readonly Entry[]): ReportTable {
  return {
    ...HEADS.unpriced,
    columns: ["Agent", "Unpriced trials", "Models"],
    rows: entries.flatMap(({ label, summary: { cost } }) =>
      cost.kind === "unpriced"
        ? [[label, String(cost.unpricedTrials), cost.models.join(", ")]]
        : [],
    ),
  };
}

function taintedTable(tainted: readonly GradedTrial[]): ReportTable {
  return {
    ...HEADS.tainted,
    columns: ["Agent", "Run", "Task", "Stage", "Reasons"],
    rows: tainted.map(({ trial, grade }) => [
      entryLabel(trial),
      trial.runId,
      trial.taskId,
      grade.correctness.stage,
      trial.ledger.taintReasons.map((reason) => `${reason.kind}: ${reason.detail}`).join("; "),
    ]),
  };
}

function clip(text: string): string {
  if (text.length <= MAX_TRIAL_CELL_CHARS) return text;
  return `${text.slice(0, MAX_TRIAL_CELL_CHARS)} [truncated]`;
}

function trialRow({ trial, grade }: GradedTrial): readonly string[] {
  const { correctness } = grade;
  const { submission } = trial.ledger;
  return [
    trial.runId,
    trial.taskId,
    entryLabel(trial),
    grade.track,
    grade.difficulty,
    correctness.stage,
    correctness.stage === "verified_ex" ? "" : correctness.error,
    (trial.ledger.ttfqMs * SECONDS_PER_MS).toFixed(2),
    trial.cost.kind === "priced" ? trial.cost.usd.toFixed(4) : "unpriced",
    trial.statsProvenance,
    clip(submission.kind === "none" ? "" : submission.sql),
    clip(grade.detail ?? ""),
  ];
}

const TRIAL_COLUMNS = [
  "Run",
  "Task",
  "Agent",
  "Track",
  "Difficulty",
  "Stage",
  "Error",
  "TTFQ (s)",
  "Cost ($)",
  "Provenance",
  "Submitted SQL",
  "Detail",
];

const ratioCell = (ratio: WorkRatio | null): string =>
  ratio === null ? NOT_AVAILABLE : `${ratio.geomean.toFixed(2)} (${ratio.sharedTasks})`;

export function buildReportTables(stats: ReportStats): {
  readonly summary: readonly ReportTable[];
  readonly trials: ReportTable;
} {
  const entries = [...stats.leaderboard, ...stats.unverified];
  const { breakdowns } = stats;
  const summary = [
    runTable(stats),
    entryTable(leaderboardHead(stats), stats.leaderboard, LEADERBOARD_METRICS),
    entryTable(HEADS.unverified, stats.unverified, LEADERBOARD_METRICS),
    taintedTable(stats.tainted),
    entryTable(HEADS.detail, entries, DETAIL_METRICS),
    unpricedTable(entries),
    deltaTable(HEADS.augmentationDeltas, "Agent", stats.augmentationDeltas),
    deltaTable(HEADS.harnessDeltas, "Model", stats.harnessDeltas),
    gridTable(HEADS.track, breakdowns.track, verifiedCell),
    gridTable(HEADS.difficulty, breakdowns.difficulty, verifiedCell),
    gridTable(HEADS.featureTag, breakdowns.featureTag, verifiedCell),
    gridTable(HEADS.errorCategory, breakdowns.errorCategory, (s) => String(s?.trialCount ?? 0)),
    gridTable(HEADS.workRatios, stats.workRatios, ratioCell),
  ];
  const trials = { ...HEADS.trials, columns: TRIAL_COLUMNS, rows: stats.trials.map(trialRow) };
  return { summary, trials };
}
