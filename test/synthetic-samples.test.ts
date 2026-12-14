import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readRunFile, writeGradeRecords } from "../src/grader/run-files.ts";
import { instancesOf } from "../src/grader/synthetic-instances.ts";
import { isRunId, isTaskId } from "../src/types/ids.ts";
import type { ColumnSchema, TableSchema } from "../src/types/schema.ts";
import type { SqlLiteral } from "../src/types/sql-ast.ts";
import type { GradeRecord } from "../src/types/grade.ts";

const NAMES = ["Aaron Appindangoye", "Abdelaziz Barrada", "Abdou Diallo", "Abel Hernandez"];
const MORE_NAMES = ["Adam Lallana", "Adrian Mariappa", "Alan Dzagoev", "Alex Song"];
const DAYS = ["1992-02-29", "1989-12-15", "1991-05-13", "1982-05-08", "1979-11-08", "1986-12-18"];
const BIRTHDAYS = [...DAYS, "1990-06-17", "1987-09-09"].map((day) => `${day} 00:00:00`);

function column(name: string, samples: readonly string[]): ColumnSchema {
  return {
    name,
    sqlType: "text",
    kind: "text",
    notNull: false,
    comment: null,
    enumValues: null,
    samples,
  };
}

const PLAYER: TableSchema = {
  schema: "public",
  name: "player",
  comment: null,
  columns: [column("player_name", [...NAMES, ...MORE_NAMES]), column("birthday", BIRTHDAYS)],
  primaryKey: [],
  foreignKeys: [],
  ruleSql: [],
};

function literal(text: string, at: string | null): SqlLiteral {
  return { kind: "string", text, context: "predicate", column: at };
}

// bird:1044 compares SUBSTR(birthday, 1, 7) with '1970-10', which ties the literal to no column.
function query(...literals: readonly SqlLiteral[]) {
  const ast = { tables: ["player"], orderByKeys: [], hasLimit: false, features: [] };
  return { sql: "SELECT player_name FROM player", ast: { ...ast, literals, environmentReads: [] } };
}

function cellsOf(at: number, ...literals: readonly SqlLiteral[]): string[] {
  return instancesOf([PLAYER], [query(...literals)]).flatMap((instance) =>
    instance.flatMap(({ rows }) =>
      rows.flatMap((row) => (row[at]?.kind === "text" ? [row[at].value] : [])),
    ),
  );
}

test("a literal tied to no column stays out of text columns whose samples look different", () => {
  const loose = literal("1970-10", null);
  expect([...cellsOf(0, loose), ...cellsOf(1, loose)]).not.toContain("1970-10");
});

test("text columns draw their values from their samples", () => {
  const [names, birthdays] = [cellsOf(0), cellsOf(1)];
  expect([names.length, birthdays.length]).not.toContain(0);
  expect(names.filter((name) => ![...NAMES, ...MORE_NAMES].includes(name))).toEqual([]);
  expect(birthdays.filter((birthday) => !BIRTHDAYS.includes(birthday))).toEqual([]);
});

test("a loose literal shaped like the samples, and a column's own literal, still land", () => {
  const born = literal("1970-10-01 00:00:00", null);
  const named = literal("Pele", "player.player_name");
  expect(cellsOf(1, born, named)).toContain("1970-10-01 00:00:00");
  expect(cellsOf(0, born, named)).toContain("Pele");
  expect(cellsOf(0, born, named)).not.toContain("1970-10-01 00:00:00");
});

test("the same query and catalog give the same instances", () => {
  const loose = literal("1970-10", null);
  expect(instancesOf([PLAYER], [query(loose)])).toEqual(instancesOf([PLAYER], [query(loose)]));
});

const root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-samples-"));
afterAll(() => rm(root, { recursive: true, force: true }));

test("a stored witness keeps the samples its instance was drawn from", async () => {
  const [instance = []] = instancesOf([PLAYER], [query()]);
  const [runId, taskId] = ["samples", "bird:1044"];
  if (!isRunId(runId) || !isTaskId(taskId)) throw new Error("invalid ids");
  const failed = { ok: false, error: { kind: "timeout", message: "late" } } as const;
  const witness = { instance, gold: { columns: [], rows: [] }, candidate: failed };
  const grade: GradeRecord = {
    ...{ runId, taskId, agent: "claude", augmentation: "raw" },
    ...{ track: "functional", difficulty: "hard", featureTags: [], detail: null },
    correctness: { stage: "strict_ex", error: "coincidental_fp", witness },
    efficiency: { kind: "ineligible" },
  };
  const file = path.join(root, "grades.jsonl");
  await writeGradeRecords(file, [grade]);
  expect(await readRunFile(root, "grades")).toEqual({ ok: true, value: [grade] });
});
