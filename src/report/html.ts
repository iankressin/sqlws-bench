import { buildReportTables, type ReportTable } from "./markdown.ts";
import type { Entry, ReportStats } from "./stats.ts";

const CHART_WIDTH_PX = 560;
const CHART_HEIGHT_PX = 320;
const CHART_MARGIN_PX = 56;
const POINT_RADIUS_PX = 5;
const LABEL_OFFSET_PX = 8;
const X_AXIS_HEADROOM_RATIO = 1.25;
const PERCENT_PER_RATE = 100;
const SECONDS_PER_MS = 0.001;

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const CSS = `
:root { color-scheme: light dark; --fg: #1d1d1f; --bg: #ffffff; --muted: #5f6368; --line: #d0d4d9; --accent: #0b57d0; --frontier: #b3261e; }
@media (prefers-color-scheme: dark) { :root { --fg: #e8eaed; --bg: #16181c; --muted: #a8adb4; --line: #3a3f45; --accent: #8ab4f8; --frontier: #f28b82; } }
body { font: 14px/1.5 system-ui, sans-serif; margin: 2rem; color: var(--fg); background: var(--bg); }
h1 { font-size: 1.5rem; }
h2 { font-size: 1.15rem; margin-top: 2rem; }
.note { color: var(--muted); max-width: 72ch; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { border-bottom: 1px solid var(--line); padding: 4px 10px; text-align: left; vertical-align: top; }
td { white-space: nowrap; }
#trials-table td { white-space: pre-wrap; max-width: 60ch; overflow-wrap: anywhere; }
th button { font: inherit; font-weight: 600; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; }
th button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
input[type="search"] { font: inherit; padding: 4px 8px; margin-bottom: 8px; color: var(--fg); background: var(--bg); border: 1px solid var(--line); }
.charts { display: flex; flex-wrap: wrap; gap: 2rem; }
figure { margin: 0; }
svg text { fill: var(--fg); font-size: 11px; }
.axis { stroke: var(--muted); }
.frontier-line { fill: none; stroke: var(--frontier); stroke-width: 1.5; }
.frontier circle { fill: var(--frontier); stroke: var(--frontier); }
.dominated circle { fill: none; stroke: var(--muted); stroke-width: 1.5; }
`;

const SCRIPT = `
for (const button of document.querySelectorAll("th > button")) {
  button.addEventListener("click", () => {
    const header = button.parentElement;
    const body = header.closest("table").tBodies[0];
    const descending = header.getAttribute("aria-sort") !== "descending";
    for (const other of header.parentElement.children) other.removeAttribute("aria-sort");
    header.setAttribute("aria-sort", descending ? "descending" : "ascending");
    const text = (row) => row.cells[header.cellIndex].textContent;
    const rows = [...body.rows].sort((a, b) => {
      const x = parseFloat(text(a));
      const y = parseFloat(text(b));
      const order = Number.isNaN(x) || Number.isNaN(y) ? text(a).localeCompare(text(b)) : x - y;
      return descending ? -order : order;
    });
    body.append(...rows);
  });
}
for (const input of document.querySelectorAll("input[data-filter]")) {
  const body = document.getElementById(input.dataset.filter).tBodies[0];
  input.addEventListener("input", () => {
    const needle = input.value.toLowerCase();
    for (const row of body.rows) row.hidden = !row.textContent.toLowerCase().includes(needle);
  });
}
`;

interface Point {
  readonly label: string;
  readonly x: number;
  readonly y: number;
}

interface Chart {
  readonly title: string;
  readonly xTitle: string;
  readonly xDigits: number;
  readonly points: readonly Point[];
  readonly omitted: readonly string[];
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

function tableHtml(table: ReportTable): string {
  const id = escapeHtml(table.id);
  const lines = [`<section id="${id}">`, `<h2>${escapeHtml(table.title)}</h2>`];
  if (table.note !== null) lines.push(`<p class="note">${escapeHtml(table.note)}</p>`);
  if (table.rows.length === 0) return [...lines, "<p>No entries.</p>", "</section>"].join("\n");
  const headers = table.columns.map(
    (column) => `<th><button type="button">${escapeHtml(column)}</button></th>`,
  );
  const row = (cells: readonly string[]): string =>
    `<tr>${cells.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`;
  return [
    ...lines,
    `<input type="search" placeholder="Filter rows" aria-label="Filter ${escapeHtml(table.title)}" data-filter="${id}-table">`,
    `<div class="scroll"><table id="${id}-table">`,
    `<thead><tr>${headers.join("")}</tr></thead>`,
    "<tbody>",
    ...table.rows.map(row),
    "</tbody>",
    "</table></div>",
    "</section>",
  ].join("\n");
}

// A point is on the frontier when no other point is both lower on x and at least as high on y.
function paretoFrontier(points: readonly Point[]): readonly Point[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || b.y - a.y);
  const frontier: Point[] = [];
  for (const point of sorted) {
    const best = frontier.at(-1);
    if (best === undefined || point.y > best.y) frontier.push(point);
  }
  return frontier;
}

function scatterSvg(chart: Chart): string {
  const caption = `<figcaption>${escapeHtml(chart.title)}</figcaption>`;
  if (chart.points.length === 0) return `<figure>${caption}<p>No entries.</p></figure>`;
  const frontier = paretoFrontier(chart.points);
  const maxX = Math.max(...chart.points.map((point) => point.x));
  const spanX = maxX > 0 ? maxX * X_AXIS_HEADROOM_RATIO : 1;
  const left = CHART_MARGIN_PX;
  const right = CHART_WIDTH_PX - CHART_MARGIN_PX;
  const top = CHART_MARGIN_PX;
  const bottom = CHART_HEIGHT_PX - CHART_MARGIN_PX;
  const px = (x: number): number => left + (x / spanX) * (right - left);
  const py = (y: number): number => bottom - (y / PERCENT_PER_RATE) * (bottom - top);
  const at = (value: number): string => value.toFixed(1);
  // Labels alternate above and below in x order so neighbouring points do not print over each other.
  const byX = [...chart.points].sort((a, b) => a.x - b.x);
  const marks = byX.map((point, i) => {
    const labelY = py(point.y) + (i % 2 === 0 ? -LABEL_OFFSET_PX : 2 * LABEL_OFFSET_PX);
    const kind = frontier.includes(point) ? "frontier" : "dominated";
    const tip = `${point.label}: ${point.x.toFixed(chart.xDigits)}, ${point.y.toFixed(1)}%`;
    return [
      `<g class="${kind}">`,
      `<circle cx="${at(px(point.x))}" cy="${at(py(point.y))}" r="${POINT_RADIUS_PX}"><title>${escapeHtml(tip)}</title></circle>`,
      `<text x="${at(px(point.x) + LABEL_OFFSET_PX)}" y="${at(labelY)}">${escapeHtml(point.label)}</text>`,
      "</g>",
    ].join("");
  });
  const line = frontier.map((point) => `${at(px(point.x))},${at(py(point.y))}`).join(" ");
  const omitted =
    chart.omitted.length === 0
      ? ""
      : `<p class="note">Not plotted, unpriced: ${escapeHtml(chart.omitted.join(", "))}</p>`;
  return [
    "<figure>",
    caption,
    `<svg viewBox="0 0 ${CHART_WIDTH_PX} ${CHART_HEIGHT_PX}" width="${CHART_WIDTH_PX}" height="${CHART_HEIGHT_PX}" role="img" aria-label="${escapeHtml(chart.title)}">`,
    `<line class="axis" x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}"/>`,
    `<line class="axis" x1="${left}" y1="${top}" x2="${left}" y2="${bottom}"/>`,
    `<text x="${left}" y="${bottom + 16}">0</text>`,
    `<text x="${right}" y="${bottom + 16}" text-anchor="end">${spanX.toFixed(chart.xDigits)}</text>`,
    `<text x="${(left + right) / 2}" y="${CHART_HEIGHT_PX - 12}" text-anchor="middle">${escapeHtml(chart.xTitle)}</text>`,
    `<text x="${left - 6}" y="${top + 4}" text-anchor="end">100%</text>`,
    `<text x="${left - 6}" y="${bottom}" text-anchor="end">0%</text>`,
    `<text x="${left}" y="${top - 16}">Verified EX %</text>`,
    `<polyline class="frontier-line" points="${line}"/>`,
    ...marks,
    "</svg>",
    omitted,
    "</figure>",
  ].join("\n");
}

function chartsHtml(entries: readonly Entry[]): string {
  const accuracy = (entry: Entry): number => entry.summary.verifiedExRate * PERCENT_PER_RATE;
  const cost: Chart = {
    title: "Mean cost vs Verified EX",
    xTitle: "Mean cost ($)",
    xDigits: 4,
    points: entries.flatMap((entry) => {
      const { cost: spent } = entry.summary;
      return spent.kind === "priced"
        ? [{ label: entry.label, x: spent.meanCostUsd, y: accuracy(entry) }]
        : [];
    }),
    omitted: entries.filter((e) => e.summary.cost.kind === "unpriced").map((e) => e.label),
  };
  const ttfq: Chart = {
    title: "Median TTFQ vs Verified EX",
    xTitle: "Median TTFQ (s)",
    xDigits: 2,
    points: entries.map((entry) => ({
      label: entry.label,
      x: entry.summary.p50TtfqMs * SECONDS_PER_MS,
      y: accuracy(entry),
    })),
    omitted: [],
  };
  return [
    '<section id="pareto">',
    "<h2>Pareto views (wire_verified)</h2>",
    '<p class="note">Filled points lie on the Pareto frontier, where no other main leaderboard entry has a lower x value and at least the same Verified EX %.</p>',
    `<div class="charts">${scatterSvg(cost)}${scatterSvg(ttfq)}</div>`,
    "</section>",
  ].join("\n");
}

export function renderHtml(stats: ReportStats): string {
  const { summary, trials } = buildReportTables(stats);
  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>sqlbench report ${escapeHtml(stats.config.runId)}</title>`,
    `<style>${CSS}</style>`,
    "</head>",
    "<body>",
    "<h1>sqlbench report</h1>",
    ...summary.map(tableHtml),
    chartsHtml(stats.leaderboard),
    tableHtml(trials),
    `<script>${SCRIPT}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}
