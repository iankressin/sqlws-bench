import { describe, expect, test } from "bun:test";
import { renderHtml } from "../src/report/html.ts";
import { renderMarkdown } from "../src/report/markdown.ts";
import {
  buildReportStats,
  type GradedTrial,
  type ReportInputError,
  type ReportStats,
} from "../src/report/stats.ts";
import {
  COINCIDENTAL,
  CONFIG,
  DUPLICATES,
  EXEC_ERROR,
  HARDCODED,
  NO_SUBMISSION,
  RELAXED,
  VERIFIED,
  cell,
  graded,
  joined,
  profiled,
  report,
  section,
  summaryOf,
  work,
} from "./report-fixtures.ts";
import type { EfficiencyGrade, GradeRecord } from "../src/types/grade.ts";
import type { TrialCost, TrialRecord } from "../src/types/trial.ts";

describe("stats", () => {
  test("funnel rates share the all-trials denominator", () => {
    const stages = [VERIFIED, COINCIDENTAL, HARDCODED, RELAXED, DUPLICATES, EXEC_ERROR];
    const rows = [...stages, NO_SUBMISSION, VERIFIED].map((correctness, i) =>
      graded({ task: `t${i}`, correctness }),
    );
    const s = summaryOf(rows);
    const rates = [s.verifiedExRate, s.strictExRate, s.relaxedExRate, s.coincidentalFpRate];
    expect([...rates, s.execValidRate]).toEqual([0.25, 0.5, 0.625, 0.125, 0.75]);
  });

  test("efficiency rollups average every eligible trial and score failures as 0", () => {
    const efficiencies: readonly EfficiencyGrade[] = [
      profiled(10, 100, { mostEfficient: true }),
      profiled(40, 50),
      { kind: "unverified" },
      { kind: "profile_failed", error: { kind: "timeout", message: "slow" } },
      { kind: "ineligible" },
    ];
    const summary = summaryOf(
      efficiencies.map((efficiency, i) => graded({ task: `t${i}`, efficiency })),
    );
    expect(summary.bufferEfficiencyScore).toBe(37.5);
    expect(summary.mostEfficientRate).toBe(0.25);
    expect(summary.beatsGoldRate).toBe(0.25);
    expect(summaryOf([graded({})]).bufferEfficiencyScore).toBeNull();
  });

  test("track 4 geomean speedup charges failed optimize trials 1.0x", () => {
    const quadrupled = profiled(100, 80, { baselineWork: work(400) });
    const rows = [
      graded({ task: "o1", track: "optimize", efficiency: quadrupled }),
      graded({ task: "o2", track: "optimize", efficiency: { kind: "unverified" } }),
      graded({ task: "f1", efficiency: profiled(10, 80, { baselineWork: work(1_000) }) }),
    ];
    expect(summaryOf(rows).track4GeomeanSpeedup).toBeCloseTo(2, 12);
    expect(summaryOf([graded({})]).track4GeomeanSpeedup).toBeNull();
  });

  test.each([
    { ttfq: [4_000, 1_000, 3_000, 2_000], p50: 2_000, p90: 4_000, ttfs50: 2_000 },
    { ttfq: [7, 1, 2, 3, 4, 5, 6, 8, 9, 10], p50: 5, p90: 9, ttfs50: 5 },
    { ttfq: [250], p50: 250, p90: 250, ttfs50: null },
  ])("percentiles use the nearest rank and skip trials without SQL, case %#", (sample) => {
    const rows = sample.ttfq.map((ttfqMs, i) =>
      graded({ task: `t${i}`, ttfqMs, ttfsMs: i === 0 ? null : ttfqMs }),
    );
    const { p50TtfqMs, p90TtfqMs, p50TtfsMs } = summaryOf(rows);
    expect([p50TtfqMs, p90TtfqMs, p50TtfsMs]).toEqual([sample.p50, sample.p90, sample.ttfs50]);
  });

  test("join rejects trials and grades that do not pair one to one", () => {
    const one = graded({ task: "t1" });
    const two = graded({ task: "t2" });
    type Case = [TrialRecord[], GradeRecord[], ReportInputError["kind"], GradedTrial];
    const cases: readonly Case[] = [
      [[one.trial, two.trial], [one.grade], "ungraded_trial", two],
      [[one.trial], [one.grade, two.grade], "orphan_grade", two],
      [[one.trial, one.trial], [one.grade], "duplicate_trial", one],
      [[one.trial], [one.grade, one.grade], "duplicate_grade", one],
    ];
    for (const [trials, grades, kind, culprit] of cases) {
      const result = buildReportStats([CONFIG], trials, grades);
      const error = result.ok ? null : [result.error.kind, result.error.key.taskId];
      expect(error).toEqual([kind, culprit.trial.taskId]);
    }
  });
});

describe("leaderboards and deltas", () => {
  test("zero verified trials leave cost per verified query n/a instead of NaN", () => {
    const rows = [
      graded({ correctness: EXEC_ERROR }),
      graded({ task: "t2", correctness: DUPLICATES }),
    ];
    const stats = report(rows);
    expect(stats.leaderboard[0]?.summary.cost).toEqual({
      kind: "priced",
      totalCostUsd: 0.02,
      meanCostUsd: 0.01,
      costPerVerifiedQueryUsd: null,
    });
    const markdown = renderMarkdown(stats);
    const leaderboardCell = (column: string): string =>
      cell(markdown, "Main leaderboard (wire_verified)", "claude@raw", column);
    const columns = ["Cost / Verified Query ($)", "Mean Cost ($)", "Median TTFQ (s)"];
    expect(columns.map(leaderboardCell)).toEqual(["n/a", "0.0100", "1.00"]);
    expect(markdown).not.toMatch(/NaN|Infinity/);
  });

  test("an unpriced trial blanks its entry cost and is listed by model", () => {
    const unpriced: TrialCost = { kind: "unpriced", models: ["mystery-model"] };
    const markdown = renderMarkdown(report([graded({}), graded({ task: "t2", cost: unpriced })]));
    const leaderboard = "Main leaderboard (wire_verified)";
    expect(cell(markdown, leaderboard, "claude@raw", "Mean Cost ($)")).toBe("unpriced (1)");
    expect(cell(markdown, "Secondary metrics", "claude@raw", "Total Cost ($)")).toBe(
      "unpriced (1)",
    );
    expect(cell(markdown, "Unpriced trials", "claude@raw", "Models")).toBe("mystery-model");
  });

  test.each([
    { name: "mixed provenance", wired: true },
    { name: "only cli_stream_unverified trials", wired: false },
  ])("unverified entries stay out of the main leaderboard ($name)", ({ wired }) => {
    const unverified = { agent: "codex", provenance: "cli_stream_unverified" } as const;
    const rows = [
      graded({ ...unverified }),
      graded({ ...unverified, task: "t2", provenance: "wire_verified" }),
    ];
    const stats = report(wired ? [...rows, graded({})] : rows);
    expect(stats.leaderboard.map((e) => e.label)).toEqual(wired ? ["claude@raw"] : []);
    expect(stats.unverified.map((e) => e.label)).toEqual(["codex@raw"]);
    const markdown = renderMarkdown(stats);
    const main = section(markdown, "Main leaderboard (wire_verified)");
    expect(main).not.toContain("codex@raw");
    expect(main.includes("No entries.")).toBe(!wired);
    expect(
      cell(markdown, "Unverified entries (cli_stream_unverified)", "codex@raw", "Provenance"),
    ).toBe("cli_stream_unverified (1 of 2)");
  });

  test("raw vs augmented deltas compare only the tasks both profiles ran", () => {
    const rows = [
      graded({ task: "t1", correctness: EXEC_ERROR }),
      graded({ task: "t2" }),
      graded({ task: "t1", aug: "skills", provenance: "cli_stream_unverified" }),
      graded({ task: "t3", aug: "skills" }),
    ];
    const stats = report(rows);
    expect(stats.augmentationDeltas.map((d) => [d.baseline, d.compared, d.sharedTasks])).toEqual([
      ["claude@raw", "claude@skills", 1],
    ]);
    const deltaCell = (column: string): string =>
      cell(renderMarkdown(stats), "Raw vs augmented", "claude", column);
    expect([deltaCell("Verified EX %"), deltaCell("Provenance")]).toEqual([
      "0.0 to 100.0 (+100.0)",
      "cli_stream_unverified (1 of 2)",
    ]);
  });

  test("harness deltas pair each CLI preset with api-agent presets on the same model", () => {
    const agents = ["claude-code", "claude", "claude-oneshot", "codex"];
    const stats = report(agents.map((agent) => graded({ agent })));
    expect(stats.harnessDeltas.map((d) => [d.group, d.baseline, d.compared])).toEqual([
      ["sonnet", "claude-oneshot@raw (oneshot)", "claude-code@raw"],
      ["sonnet", "claude@raw (api-agent)", "claude-code@raw"],
    ]);
  });

  test("work ratios divide row pages by column pages on shared solved tasks", () => {
    const rows = [
      graded({ agent: "claude", efficiency: profiled(100, 100) }),
      graded({ agent: "codex", efficiency: profiled(400, 50) }),
      graded({ agent: "codex", task: "t2", efficiency: profiled(5, 100) }),
    ];
    const { workRatios } = report(rows);
    const round = (ratio: { geomean: number; sharedTasks: number } | null): string =>
      ratio === null ? "n/a" : `${ratio.geomean.toFixed(9)} over ${ratio.sharedTasks}`;
    expect(workRatios.rows.map((row) => [row.label, ...row.cells.map(round)])).toEqual([
      ["claude@raw", "n/a", "0.250000000 over 1"],
      ["codex@raw", "4.000000000 over 1", "n/a"],
    ]);
  });

  test("breakdowns split trials by track, feature tag and error category", () => {
    const rows = [
      graded({ task: "t1", tags: ["window", "cte"] }),
      graded({ task: "t2", tags: ["cte"], track: "optimize", correctness: EXEC_ERROR }),
      graded({ task: "t3", track: "warehouse", correctness: EXEC_ERROR }),
    ];
    const { breakdowns } = report(rows);
    const cells = (grid: ReportStats["breakdowns"]["track"]): string[] =>
      (grid.rows[0]?.cells ?? []).map(
        (s, i) => `${grid.columns[i]} ${s?.verifiedExRate}/${s?.trialCount}`,
      );
    expect(cells(breakdowns.track)).toEqual(["functional 1/1", "warehouse 0/1", "optimize 0/1"]);
    expect(cells(breakdowns.featureTag)).toEqual(["cte 0.5/2", "window 1/1"]);
    expect(cells(breakdowns.errorCategory)).toEqual(["exec_error 0/2"]);
  });
});

describe("runs", () => {
  const LEADERBOARD = "Main leaderboard (wire_verified)";
  const ESTIMATE = "estimates at API prices, not money spent";

  // A live run on a subscription token reported $0.0094 as if it had been charged.
  test.each([
    ["api_key", "api_key", false],
    ["subscription", "subscription", true],
    [null, "none", false],
  ] as const)(
    "a run on credential %p shows %p, and its costs read as estimates: %p",
    (kind, shown, estimated) => {
      const markdown = renderMarkdown(
        report([graded({})], { ...CONFIG, anthropicCredential: kind }),
      );
      expect(cell(markdown, "Run", "Anthropic credential", "Value")).toBe(shown);
      expect(section(markdown, LEADERBOARD).includes(ESTIMATE)).toBe(estimated);
    },
  );
});

describe("rendering", () => {
  const hostile = "<script>alert(1)</script>";
  const rows = [
    graded({ sql: `SELECT '${hostile}'`, detail: `"quoted" & 'single'` }),
    graded({ task: "t2", cost: { kind: "unpriced", models: ["<img src=x onerror=alert(1)>"] } }),
    graded({ agent: "codex", task: "t3", correctness: EXEC_ERROR, ttfqMs: 9_000 }),
  ];

  test("html escapes every data string and loads nothing external", () => {
    const html = renderHtml(report(rows));
    expect(html).toContain("SELECT &#39;&lt;script&gt;alert(1)&lt;/script&gt;&#39;");
    expect(html).toContain("&quot;quoted&quot; &amp; &#39;single&#39;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain(hostile);
    expect(html).not.toContain("<img");
    expect(html.match(/<script[^>]*>/g)).toEqual(["<script>"]);
    expect(html).not.toMatch(/https?:|<link|@import/);
    const markdown = renderMarkdown(report(rows));
    expect(markdown).toContain("&lt;img src=x onerror=alert(1)>");
    expect(markdown).not.toContain("<img");
    expect(section(markdown, "Verified EX % by SQL feature tag")).toContain("No entries.");
    for (const text of [markdown, html]) {
      expect(text).not.toMatch(/[\u2013\u2014]|\p{Extended_Pictographic}/u);
    }
  });

  test("the Pareto chart marks only entries no other entry dominates", () => {
    const priced = (usd: number): TrialCost => ({ kind: "priced", usd });
    const points = [
      graded({ agent: "accurate", cost: priced(0.01) }),
      graded({ agent: "dominated", cost: priced(0.02), correctness: EXEC_ERROR }),
      graded({ agent: "dominated", task: "t2", cost: priced(0.02) }),
      graded({ agent: "cheap", cost: priced(0.005), correctness: EXEC_ERROR }),
    ];
    const html = renderHtml(report(points));
    const costChart = html.slice(
      html.indexOf("Mean cost vs Verified EX"),
      html.indexOf("</figure>"),
    );
    const marks = [...costChart.matchAll(/<g class="(\w+)">.*?<text[^>]*>([^<]*)<\/text><\/g>/g)];
    expect(Object.fromEntries(marks.map(([, kind, label]) => [label, kind]))).toEqual({
      "accurate@raw": "frontier",
      "dominated@raw": "dominated",
      "cheap@raw": "frontier",
    });
  });

  test("output is byte-identical for the same trials in any input order", () => {
    const trials = rows.map((row) => row.trial);
    const grades = rows.map((row) => row.grade);
    const render = (stats: ReportStats): string => `${renderMarkdown(stats)}\n${renderHtml(stats)}`;
    const first = render(joined(trials, grades));
    expect(render(joined(trials, grades))).toBe(first);
    expect(render(joined([...trials].reverse(), grades))).toBe(first);
    expect(render(joined(trials, [...grades].reverse()))).toBe(first);
  });
});
