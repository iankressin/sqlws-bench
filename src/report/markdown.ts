import type { ReportStats } from "./stats.ts";
import { buildReportTables, type ReportTable } from "./tables.ts";

const NO_ENTRIES = "No entries.";

const MARKDOWN_ESCAPES: Readonly<Record<string, string>> = {
  "\\": "\\\\",
  "|": "\\|",
  "<": "&lt;",
  "&": "&amp;",
};

function markdownCell(text: string): string {
  return text.replace(/[\\|<&]/g, (char) => MARKDOWN_ESCAPES[char] ?? char).replace(/\s+/g, " ");
}

function markdownSection(table: ReportTable): string {
  const row = (cells: readonly string[]): string => `| ${cells.map(markdownCell).join(" | ")} |`;
  const lines = [`## ${table.title}`];
  if (table.note !== null) lines.push("", table.note);
  lines.push("");
  if (table.rows.length === 0) return [...lines, NO_ENTRIES].join("\n");
  return [
    ...lines,
    row(table.columns),
    row(table.columns.map(() => "---")),
    ...table.rows.map(row),
  ].join("\n");
}

export function renderMarkdown(stats: ReportStats): string {
  const sections = buildReportTables(stats).summary.map(markdownSection);
  return `# sqlbench report\n\n${sections.join("\n\n")}\n`;
}
