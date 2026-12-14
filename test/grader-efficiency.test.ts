import { expect, test } from "bun:test";
import * as efficiency from "../src/grader/efficiency.ts";
import type { Result } from "../src/types/result.ts";
import type { DbError, WorkMetrics } from "../src/types/dialect.ts";
import type { EfficiencyGrade } from "../src/types/grade.ts";

const ok = <V>(value: V): Result<V, never> => ({ ok: true, value });
const fail = (kind: DbError["kind"]) => ({ ok: false, error: { kind, message: kind } }) as const;

const work = (logicalWork: number, execMs = logicalWork / 10): WorkMetrics => {
  return { logicalWork, workUnit: "pages_8kb", execMs, diskSpill: false, planWarnings: [] };
};
type Trial = Result<WorkMetrics, DbError> | null;
function grades(golds: efficiency.TaskPool["referenceWorks"], ...trials: Trial[]) {
  const pool = trials.flatMap((trial) => (trial?.ok === true ? [trial.value] : []));
  const grade = efficiency.efficiencyGrader({ referenceWorks: golds, baselineWork: null, pool });
  return trials.map(grade);
}
function brief(grade: EfficiencyGrade): string {
  if (grade.kind !== "profiled") return grade.kind;
  const scores = `${Math.round(grade.bufferScore)}/${Math.round(grade.timeScore)}`;
  return grade.mostEfficient ? `${scores}*` : scores;
}

const SLOW_GOLD = grades([work(5000)], ok(work(100)), ok(work(400)), null, fail("timeout"));
const FLOORED = grades([work(0, 0.01)], ok(work(1, 0.1)), ok(work(4, 0.4)));
const NEAR = grades([work(100, 1)], ok(work(105, 1.5)), ok(work(106, 1)), ok(work(100, 1.51)));
const SLOWER = grades([work(100, 10)], ok(work(100, 11)), ok(work(100, 11.1)));
const TWO_GOLDS = grades([work(300), work(200)], ok(work(800)));
const EFFICIENCY_CASES: readonly (readonly [string, EfficiencyGrade[], string])[] = [
  ["caps a 50x faster agent at 100", SLOW_GOLD, "100/100* 50/50 unverified profile_failed"],
  ["floors work at 1 page and 0.1 ms", FLOORED, "100/100* 50/50"],
  ["allows 1.05x pages and +0.5 ms", NEAR, "98/82* 97/100 100/81"],
  ["allows 1.10x time", SLOWER, "100/95* 100/95"],
  ["scores against the lightest reference", TWO_GOLDS, "50/50"],
];

test.each(EFFICIENCY_CASES)("gradeTaskEfficiency %s", (_name, graded, expected) => {
  expect(graded.map(brief).join(" ")).toBe(expected);
});
