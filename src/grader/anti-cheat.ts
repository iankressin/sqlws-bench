import type {
  CanonicalTable,
  Correctness,
  CounterexampleWitness,
  DbError,
  SchemaCatalog,
  SqlAstInfo,
  SqlLiteral,
  TaskSpec,
} from "../types.ts";
import { compareTables, type TableComparison } from "./compare.ts";

type AuditFailure = Exclude<
  Extract<Correctness, { readonly stage: "strict_ex" }>["error"],
  "coincidental_fp"
>;

interface GoldRun {
  readonly ast: SqlAstInfo;
  readonly table: CanonicalTable;
}

export interface ExecutedSubmission {
  readonly sql: string;
  readonly ast: SqlAstInfo;
  readonly table: CanonicalTable;
  readonly golds: readonly [GoldRun, ...GoldRun[]];
  readonly task: Pick<TaskSpec, "question" | "evidence" | "baselineSql" | "goldSql">;
  readonly catalog: SchemaCatalog;
}

// A null witness means the counterexample check found nothing or has not run yet.
export type FunnelEvidence =
  | { readonly reached: "no_submission" | "parse_rejected" }
  | { readonly reached: "exec_failed"; readonly error: DbError }
  | {
      readonly reached: "executed";
      readonly submission: ExecutedSubmission;
      readonly witness: CounterexampleWitness | null;
    };

interface Provenance {
  readonly text: string;
  readonly numbers: ReadonlySet<string>;
  readonly enumValues: ReadonlySet<string>;
  readonly keyColumns: ReadonlySet<string>;
  readonly outputTexts: ReadonlySet<string>;
}

const unqualified = (column: string): string => (column.split(".").at(-1) ?? column).toLowerCase();

// Entity ids are single-column primary keys and foreign-key columns. Members of a composite key
// such as (team_id, year) are plain attributes unless a foreign key covers them.
function keyColumns(catalog: SchemaCatalog): Set<string> {
  const keys = catalog.tables.flatMap((table) => [
    ...(table.primaryKey.length === 1 ? table.primaryKey : []),
    ...table.foreignKeys.flatMap((key) => [...key.columns, ...key.refColumns]),
  ]);
  return new Set(keys.map((column) => column.toLowerCase()));
}

function provenanceOf(submission: ExecutedSubmission): Provenance {
  const { task, catalog } = submission;
  const text = [task.question, task.evidence ?? "", task.baselineSql ?? "", ...task.goldSql]
    .join("\n")
    .toLowerCase();
  const enumValues = catalog.tables.flatMap((table) =>
    table.columns.flatMap((column) => column.enumValues ?? []),
  );
  const outputTexts = submission.table.rows.flatMap((row) =>
    row.flatMap((cell) => (cell.kind === "text" ? [cell.value] : [])),
  );
  return {
    text,
    numbers: new Set((text.match(/\d+(?:\.\d+)?/g) ?? []).map((digits) => String(Number(digits)))),
    enumValues: new Set(enumValues.map((value) => value.toLowerCase())),
    keyColumns: keyColumns(catalog),
    outputTexts: new Set(outputTexts),
  };
}

// Dates, numbers in quotes and separators name no entity, so only text with letters needs a source.
function isExplainedText(text: string, provenance: Provenance): boolean {
  const needle = text.toLowerCase().replace(/^%+|%+$/g, "");
  if (!/\p{L}/u.test(needle)) return true;
  return provenance.text.includes(needle) || provenance.enumValues.has(needle);
}

function isExplainedKey(text: string, provenance: Provenance): boolean {
  return /^-?\d+(?:\.\d+)?$/.test(text)
    ? provenance.numbers.has(String(Math.abs(Number(text))))
    : isExplainedText(text, provenance);
}

function isHardcoded(literal: SqlLiteral, provenance: Provenance): boolean {
  if (literal.kind === "null" || literal.kind === "boolean") return false;
  const column = literal.column === null ? null : unqualified(literal.column);
  if (literal.context === "predicate" && column !== null && provenance.keyColumns.has(column)) {
    return !isExplainedKey(literal.text, provenance);
  }
  if (literal.kind !== "string" || isExplainedText(literal.text, provenance)) return false;
  // A format string or separator never equals an output cell. A pasted answer does.
  if (literal.context === "projection") return provenance.outputTexts.has(literal.text);
  return literal.context === "predicate" && column !== null;
}

const sqlShape = (sql: string): string =>
  sql
    .replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "")
    .replace(/[\s;]+/g, "")
    .toLowerCase();

export function auditSubmission(submission: ExecutedSubmission): AuditFailure | null {
  const goldReadsTables = submission.golds.some((gold) => gold.ast.tables.length > 0);
  if (goldReadsTables && submission.ast.tables.length === 0) return "no_base_table";
  const { baselineSql } = submission.task;
  if (baselineSql !== null && sqlShape(baselineSql) === sqlShape(submission.sql)) {
    return "baseline_unchanged";
  }
  const provenance = provenanceOf(submission);
  const hardcoded = submission.ast.literals.some((literal) => isHardcoded(literal, provenance));
  return hardcoded ? "hardcoded_literal" : null;
}

function compareToGolds(submission: ExecutedSubmission): TableComparison {
  const compare = (gold: GoldRun): TableComparison =>
    compareTables(gold.table, submission.table, { orderByKeys: gold.ast.orderByKeys });
  const [primary, ...alternatives] = submission.golds;
  let best = compare(primary);
  for (const gold of alternatives) {
    if (best.strictEx) break;
    const next = compare(gold);
    if (next.strictEx || (next.relaxedEx && !best.relaxedEx)) best = next;
  }
  return best;
}

function gradeExecuted(
  submission: ExecutedSubmission,
  witness: CounterexampleWitness | null,
): Correctness {
  const comparison = compareToGolds(submission);
  if (!comparison.strictEx) {
    return { stage: "exec_valid", error: comparison.mismatch, relaxedEx: comparison.relaxedEx };
  }
  const failure = auditSubmission(submission);
  if (failure !== null) return { stage: "strict_ex", error: failure };
  if (witness !== null) return { stage: "strict_ex", error: "coincidental_fp", witness };
  return { stage: "verified_ex" };
}

export function gradeCorrectness(evidence: FunnelEvidence): Correctness {
  switch (evidence.reached) {
    case "no_submission":
    case "parse_rejected":
      return { stage: "none", error: evidence.reached };
    case "exec_failed":
      return {
        stage: "submitted",
        error: evidence.error.kind === "timeout" ? "timeout" : "exec_error",
      };
    case "executed":
      return gradeExecuted(evidence.submission, evidence.witness);
  }
}
