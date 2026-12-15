import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hostPorts, runCli } from "../src/cli.ts";
import { RUN_FILES, writeGradeRecords, writeRunConfig } from "../src/grader/run-files.ts";
import { isRunId } from "../src/types/ids.ts";
import type { RunConfigSnapshot } from "../src/types/run.ts";
import { brand, CONFIG, cell, graded } from "./report-fixtures.ts";

const root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-5t-report-"));
afterAll(() => rm(root, { recursive: true, force: true }));

// A run directory as grade leaves it: config.json, trials.jsonl and grades.jsonl.
async function runDir(name: string, augmentation: string, extra: Partial<RunConfigSnapshot> = {}) {
  const runId = brand(isRunId, name);
  const dir = path.join(root, name);
  const rows = ["t1", "t2"].map((task) => graded({ aug: augmentation, task }));
  const trials = rows.map(({ trial }) => ({ ...trial, runId }));
  const profile = { profile: augmentation, digestSha256: "a".repeat(64) };
  const config = { ...CONFIG, runId, agents: [], augmentation: profile, ...extra };
  await writeRunConfig(path.join(dir, RUN_FILES.config), config);
  await Bun.write(
    path.join(dir, RUN_FILES.trials),
    trials.map((t) => `${JSON.stringify(t)}\n`),
  );
  await writeGradeRecords(
    path.join(dir, RUN_FILES.grades),
    rows.map(({ grade }) => ({ ...grade, runId })),
  );
  return dir;
}

async function report(runDir: string, compared: readonly string[]) {
  const lines: string[] = [];
  const argv = ["report", "--run", runDir, "--compare-runs", compared.join(",")];
  const code = await runCli(argv, (line) => lines.push(line), { ...hostPorts(), rootDir: root });
  const written = Bun.file(path.join(runDir, "report.md"));
  return { code, text: lines.join("\n"), markdown: code === 0 ? await written.text() : "" };
}

describe("report --compare-runs", () => {
  test("a raw run and a skill run of one agent fill Raw vs augmented", async () => {
    const raw = await runDir("raw-run", "raw");
    const skill = await runDir("skill-run", "skill", { anthropicCredential: "subscription" });
    const { code, text, markdown } = await report(raw, [skill]);
    expect([code, text]).toEqual([0, `wrote report.md and report.html in ${raw}`]);
    const delta = (column: string): string => cell(markdown, "Raw vs augmented", "claude", column);
    expect([delta("Baseline"), delta("Compared"), delta("Shared tasks")]).toEqual([
      "claude@raw",
      "claude@skill",
      "2",
    ]);
    const run = (field: string): string => cell(markdown, "Run", field, "Value");
    expect(run("Runs in report")).toBe("raw-run, skill-run");
    expect(run("Anthropic credential")).toBe("raw-run: api_key; skill-run: subscription");
    expect(markdown).toContain("estimates at API prices, not money spent");
  });

  test("a compared run on another task manifest, or with no grades, is refused by name", async () => {
    const raw = await runDir("raw-alone", "raw");
    const other = await runDir("other-manifest", "skill", { manifestSha256: "e".repeat(64) });
    const refused = await report(raw, [other]);
    expect([refused.code, refused.text]).toEqual([
      1,
      `manifest_mismatch: ${other} ran a different task manifest than this run`,
    ]);
    const ungraded = await runDir("ungraded", "skill");
    await rm(path.join(ungraded, RUN_FILES.grades));
    const unread = await report(raw, [ungraded]);
    expect([unread.code, unread.text]).toEqual([
      1,
      `run_ungraded: ${ungraded} has no grades; run sqlbench grade first`,
    ]);
  });
});
