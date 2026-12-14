import { appendFile } from "node:fs/promises";
import type * as T from "../types.ts";
import { isRunId, isTaskId } from "../types.ts";
import {
  bool,
  child,
  choice,
  type Choices,
  fail,
  items,
  list,
  type Node,
  node,
  nullable,
  num,
  oneOf,
  parseJson,
  str,
  text,
} from "../types/json.ts";

type FailedStage = Exclude<T.Correctness["stage"], "verified_ex">;
type ErrorAt<S extends FailedStage> = Extract<T.Correctness, { readonly stage: S }>["error"];

const TRACKS: Choices<T.TrackId> = {
  functional: true,
  dirty_schema: true,
  warehouse: true,
  optimize: true,
};
const DIFFICULTIES: Choices<T.Difficulty> = { simple: true, moderate: true, hard: true };
const FEATURE_TAGS: Choices<T.SqlFeatureTag> = {
  "joins>=3": true,
  window: true,
  cte: true,
  subquery: true,
  set_op: true,
  case_agg: true,
  ratio_div: true,
  null_trap: true,
  sargability: true,
  rewrite: true,
};
const VALUE_KINDS: Choices<T.CanonicalValue["kind"]> = {
  null: true,
  bool: true,
  float: true,
  int: true,
  decimal: true,
  text: true,
  bytes: true,
  date: true,
  timestamp_utc: true,
  json: true,
};
const DB_ERROR_KINDS: Choices<T.DbError["kind"]> = {
  syntax: true,
  catalog: true,
  timeout: true,
  runtime: true,
  rejected: true,
};
const STAGES: Choices<T.Correctness["stage"]> = {
  none: true,
  submitted: true,
  exec_valid: true,
  strict_ex: true,
  verified_ex: true,
};
const NONE_ERRORS: Choices<ErrorAt<"none">> = { no_submission: true, parse_rejected: true };
const SUBMITTED_ERRORS: Choices<ErrorAt<"submitted">> = { exec_error: true, timeout: true };
const MISMATCHES: Choices<ErrorAt<"exec_valid">> = {
  row_count_mismatch: true,
  duplicate_rows: true,
  column_mismatch: true,
  order_mismatch: true,
  value_mismatch: true,
};
const STRICT_ERRORS: Choices<ErrorAt<"strict_ex">> = {
  hardcoded_literal: true,
  no_base_table: true,
  baseline_unchanged: true,
  environment_read: true,
  unchecked: true,
  coincidental_fp: true,
};
const EFFICIENCY_KINDS: Choices<T.EfficiencyGrade["kind"]> = {
  ineligible: true,
  unverified: true,
  profile_failed: true,
  profiled: true,
};
const WORK_UNITS: Choices<T.WorkMetrics["workUnit"]> = {
  pages_8kb: true,
  bytes_scanned: true,
  rows_scanned: true,
};
const PLAN_WARNINGS: Choices<T.PlanWarning> = {
  external_sort: true,
  multi_batch_hash: true,
  cartesian_nested_loop: true,
};

function canonicalValue(value: unknown, where: string): T.CanonicalValue {
  const n = node(value, where);
  const kind = oneOf(n, "kind", VALUE_KINDS);
  switch (kind) {
    case "null":
      return { kind };
    case "bool":
      return { kind, value: bool(n, "value") };
    // JSON has no NaN or Infinity, so a non-finite cell was written as null and reads back as NaN.
    case "float":
      return { kind, value: n.value["value"] === null ? Number.NaN : num(n, "value") };
    case "int":
    case "decimal":
    case "text":
    case "bytes":
    case "date":
    case "timestamp_utc":
    case "json":
      return { kind, value: str(n, "value") };
  }
}

const canonicalRow = (value: unknown, where: string): T.CanonicalRow =>
  items(value, where, canonicalValue);

function canonicalTable(n: Node): T.CanonicalTable {
  const column = (value: unknown, where: string): T.CanonicalTable["columns"][number] => {
    const c = node(value, where);
    return { name: str(c, "name"), kind: oneOf(c, "kind", VALUE_KINDS) };
  };
  return { columns: list(n, "columns", column), rows: list(n, "rows", canonicalRow) };
}

function dbError(n: Node): T.DbError {
  return { kind: oneOf(n, "kind", DB_ERROR_KINDS), message: str(n, "message") };
}

function columnSchema(value: unknown, where: string): T.ColumnSchema {
  const n = node(value, where);
  return {
    name: str(n, "name"),
    sqlType: str(n, "sqlType"),
    kind: oneOf(n, "kind", VALUE_KINDS),
    notNull: bool(n, "notNull"),
    comment: nullable(n, "comment", str),
    enumValues: nullable(n, "enumValues", (p, key) => list(p, key, text)),
  };
}

function foreignKey(value: unknown, where: string): T.ForeignKey {
  const n = node(value, where);
  return {
    columns: list(n, "columns", text),
    refSchema: str(n, "refSchema"),
    refTable: str(n, "refTable"),
    refColumns: list(n, "refColumns", text),
  };
}

function tableSchema(n: Node): T.TableSchema {
  return {
    schema: str(n, "schema"),
    name: str(n, "name"),
    comment: nullable(n, "comment", str),
    columns: list(n, "columns", columnSchema),
    primaryKey: list(n, "primaryKey", text),
    foreignKeys: list(n, "foreignKeys", foreignKey),
    ruleSql: list(n, "ruleSql", text),
  };
}

function syntheticTable(value: unknown, where: string): T.SyntheticTable {
  const n = node(value, where);
  return { table: tableSchema(child(n, "table")), rows: list(n, "rows", canonicalRow) };
}

function witness(n: Node): T.CounterexampleWitness {
  const candidate = child(n, "candidate");
  return {
    instance: list(n, "instance", syntheticTable),
    gold: canonicalTable(child(n, "gold")),
    candidate: bool(candidate, "ok")
      ? { ok: true, value: canonicalTable(child(candidate, "value")) }
      : { ok: false, error: dbError(child(candidate, "error")) },
  };
}

function correctness(n: Node): T.Correctness {
  const stage = oneOf(n, "stage", STAGES);
  switch (stage) {
    case "none":
      return { stage, error: oneOf(n, "error", NONE_ERRORS) };
    case "submitted":
      return { stage, error: oneOf(n, "error", SUBMITTED_ERRORS) };
    case "exec_valid":
      return { stage, error: oneOf(n, "error", MISMATCHES), relaxedEx: bool(n, "relaxedEx") };
    case "strict_ex": {
      const error = oneOf(n, "error", STRICT_ERRORS);
      if (error !== "coincidental_fp") return { stage, error };
      return { stage, error, witness: witness(child(n, "witness")) };
    }
    case "verified_ex":
      return { stage };
  }
}

function workMetrics(n: Node): T.WorkMetrics {
  return {
    logicalWork: num(n, "logicalWork"),
    workUnit: oneOf(n, "workUnit", WORK_UNITS),
    execMs: num(n, "execMs"),
    diskSpill: bool(n, "diskSpill"),
    planWarnings: list(n, "planWarnings", (value, where) => choice(value, where, PLAN_WARNINGS)),
  };
}

function efficiency(n: Node): T.EfficiencyGrade {
  const kind = oneOf(n, "kind", EFFICIENCY_KINDS);
  switch (kind) {
    case "ineligible":
    case "unverified":
      return { kind };
    case "profile_failed":
      return { kind, error: dbError(child(n, "error")) };
    case "profiled":
      return {
        kind,
        work: workMetrics(child(n, "work")),
        goldWork: workMetrics(child(n, "goldWork")),
        baselineWork: nullable(n, "baselineWork", (p, key) => workMetrics(child(p, key))),
        poolBestLogicalWork: num(n, "poolBestLogicalWork"),
        poolBestExecMs: num(n, "poolBestExecMs"),
        bufferScore: num(n, "bufferScore"),
        timeScore: num(n, "timeScore"),
        mostEfficient: bool(n, "mostEfficient"),
      };
  }
}

function gradeRecord(n: Node): T.GradeRecord {
  const runId = str(n, "runId");
  const taskId = str(n, "taskId");
  if (!isRunId(runId)) return fail(`${n.where}.runId`, "expected a run id");
  if (!isTaskId(taskId)) return fail(`${n.where}.taskId`, "expected a task id");
  return {
    runId,
    taskId,
    agent: str(n, "agent"),
    augmentation: str(n, "augmentation"),
    track: oneOf(n, "track", TRACKS),
    difficulty: oneOf(n, "difficulty", DIFFICULTIES),
    featureTags: list(n, "featureTags", (value, where) => choice(value, where, FEATURE_TAGS)),
    correctness: correctness(child(n, "correctness")),
    detail: nullable(n, "detail", str),
    efficiency: efficiency(child(n, "efficiency")),
  };
}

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
