import { expect, test } from "bun:test";
import { candidates, diagnostic, tailProbe } from "../scripts/sqlws-coverage.ts";
import { TASKS, trial } from "./grade-fixtures.ts";

test("keeps one first reference even without a submission and excludes optimize", () => {
  const tasks = TASKS.map((task) => ({ ...task, goldSql: ["first", "second"] as const }));
  const trials = [
    trial("run", "haiku", "answer"),
    trial("run", "haiku", null, { taskId: "plain" }),
  ];
  expect(candidates(tasks, trials).map((job) => job.sql)).toEqual(["first", "answer", "first"]);
  expect(
    candidates(
      tasks.map((task) => ({ ...task, track: "optimize" })),
      trials,
    ),
  ).toEqual([]);
  expect(() => candidates(tasks, [...trials, ...trials])).toThrow("multiple");
});

test("only a missing probe column in the law counts as acceptance", () => {
  const marker = "unknown column `zz_nope`";
  expect(diagnostic(2, "  × " + marker + "\n   ╭─[a.sql:1:4]")).toBe("accepted");
  expect(diagnostic(2, "  × unknown column `a`\n     " + marker)).toBe("unknown column `a`");
  expect(diagnostic(2, "  × " + marker + "\n   ╭─[a.sql:2:8]")).toBe(marker);
  expect(() => diagnostic(0, "  × " + marker)).toThrow("exit");
  expect(() => diagnostic(2, "unexpected error")).toThrow("diagnostic");
});

test("exploratory removal respects nested queries, comments, strings and UTF8 offsets", async () => {
  const sql = "SELECT 'é LIMIT' FROM (SELECT x FROM t ORDER BY x LIMIT 1) s /* ORDER BY */";
  expect(await tailProbe(sql)).toBeNull();
  expect(await tailProbe(sql + " ORDER BY x")).toEqual({ kind: "order", sql });
  expect(await tailProbe(sql + " ORDER BY x DESC LIMIT 3")).toEqual({ kind: "slice", sql });
  expect(await tailProbe(sql + " OFFSET 2")).toEqual({ kind: "slice", sql });
});
