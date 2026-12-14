import { appendFile } from "node:fs/promises";
import type * as T from "../types.ts";
import { gradeRecord } from "../types/artifacts/grades.ts";
import { parseJson } from "../types/json.ts";

// null means the run has not been graded yet, which callers report instead of treating as empty.
export async function readGradeRecords(file: string): Promise<readonly T.GradeRecord[] | null> {
  const source = Bun.file(file);
  if (!(await source.exists())) return null;
  const lines = (await source.text()).split("\n");
  return lines.flatMap((line, index) =>
    line.trim() === "" ? [] : [gradeRecord(parseJson(line, `${file}:${index + 1}`))],
  );
}

const gradeLines = (grades: readonly T.GradeRecord[]): string =>
  grades.map((grade) => `${JSON.stringify(grade)}\n`).join("");

export async function writeGradeRecords(
  file: string,
  grades: readonly T.GradeRecord[],
): Promise<void> {
  await Bun.write(file, gradeLines(grades));
}

export async function appendGradeRecords(
  file: string,
  grades: readonly T.GradeRecord[],
): Promise<void> {
  await appendFile(file, gradeLines(grades));
}
