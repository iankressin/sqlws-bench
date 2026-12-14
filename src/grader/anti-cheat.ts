import type {
  CanonicalTable,
  Correctness,
  DbError,
  OrderByKey,
  SchemaCatalog,
  SqlAstInfo,
  SqlLiteral,
  TaskSpec,
} from "../types.ts";
import { compareTables, type TableComparison } from "./compare.ts";
import type { CounterexampleOutcome } from "./counterexample.ts";

type AuditFailure = Exclude<
  Extract<Correctness, { readonly stage: "strict_ex" }>["error"],
  "coincidental_fp" | "unchecked"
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

// "executed" is the evidence before the counterexample check has run. It can fail a submission
// but never verify one.
export type FunnelEvidence =
  | { readonly reached: "no_submission" | "parse_rejected" }
  | { readonly reached: "exec_failed"; readonly error: DbError }
  | { readonly reached: "executed"; readonly submission: ExecutedSubmission }
  | {
      readonly reached: "counterexample_checked";
      readonly submission: ExecutedSubmission;
      readonly outcome: CounterexampleOutcome;
    };

// detail is the text for GradeRecord.detail. awaiting_counterexample means the submission passed
// the audit, so the caller runs findCounterexample and grades again with its outcome.
export type FunnelVerdict =
  | { readonly kind: "graded"; readonly correctness: Correctness; readonly detail: string | null }
  | { readonly kind: "awaiting_counterexample" };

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

// A submission may read the task's tables and its own CTEs. The dialect names every other read.
function environmentReads({ ast, catalog }: ExecutedSubmission): string[] {
  const known = new Set(catalog.tables.flatMap(({ schema, name }) => [name, `${schema}.${name}`]));
  const foreign = ast.tables.filter((name) => !known.has(name)).map((name) => `relation ${name}`);
  return [...new Set([...(ast.environmentReads ?? []), ...foreign])];
}

export function auditSubmission(submission: ExecutedSubmission): AuditFailure | null {
  if (environmentReads(submission).length > 0) return "environment_read";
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

// A key that SELECT * hides carries only its column's name, which the gold result's header places.
function placedKeys({ ast, table }: GoldRun): OrderByKey[] {
  return ast.orderByKeys.map((key) => {
    if (key.outputIndex !== null || key.outputName === undefined) return key;
    const named = table.columns.flatMap(({ name }, at) => (name === key.outputName ? [at] : []));
    return named.length === 1 ? { ...key, outputIndex: named[0] ?? null } : key;
  });
}

function compareToGolds(submission: ExecutedSubmission): TableComparison {
  const compare = (gold: GoldRun): TableComparison =>
    compareTables(gold.table, submission.table, { orderByKeys: placedKeys(gold) });
  const [primary, ...alternatives] = submission.golds;
  let best = compare(primary);
  for (const gold of alternatives) {
    if (best.strictEx) break;
    const next = compare(gold);
    if (next.strictEx || (next.relaxedEx && !best.relaxedEx)) best = next;
  }
  return best;
}

const graded = (correctness: Correctness, detail: string | null = null): FunnelVerdict => {
  return { kind: "graded", correctness, detail };
};

function gradeOutcome(outcome: CounterexampleOutcome): FunnelVerdict {
  switch (outcome.kind) {
    case "refuted": {
      const { witness, candidateAlsoReads: tables, rowOrderUnchecked: why } = outcome;
      const correctness: Correctness = { stage: "strict_ex", error: "coincidental_fp", witness };
      const notes = [
        ...(tables === undefined
          ? []
          : [`refuted on gold-only data; candidate also reads: ${tables.join(", ")}`]),
        ...(why === undefined ? [] : [`row-order check could not run: ${why}`]),
      ];
      return graded(correctness, notes.length === 0 ? null : notes.join("; "));
    }
    case "survived":
      if (outcome.instancesChecked < 1) {
        throw new Error("a survived counterexample check needs at least one checked instance");
      }
      return graded({ stage: "verified_ex" });
    case "not_applicable": {
      const detail = `no counterexample check: ${outcome.reason}`;
      return graded({ stage: "strict_ex", error: "unchecked" }, detail);
    }
  }
}

function gradeExecuted(
  evidence: Extract<FunnelEvidence, { readonly submission: ExecutedSubmission }>,
): FunnelVerdict {
  const comparison = compareToGolds(evidence.submission);
  if (!comparison.strictEx) {
    const { mismatch: error, relaxedEx, detail } = comparison;
    return graded({ stage: "exec_valid", error, relaxedEx }, detail);
  }
  const failure = auditSubmission(evidence.submission);
  if (failure === "environment_read") {
    const reads = environmentReads(evidence.submission).join(", ");
    return graded(
      { stage: "strict_ex", error: failure },
      `reads besides the task's tables: ${reads}`,
    );
  }
  if (failure !== null) return graded({ stage: "strict_ex", error: failure });
  if (evidence.reached === "executed") return { kind: "awaiting_counterexample" };
  return gradeOutcome(evidence.outcome);
}

export function gradeCorrectness(evidence: FunnelEvidence): FunnelVerdict {
  switch (evidence.reached) {
    case "no_submission":
    case "parse_rejected":
      return graded({ stage: "none", error: evidence.reached });
    case "exec_failed": {
      const error = evidence.error.kind === "timeout" ? "timeout" : "exec_error";
      return graded({ stage: "submitted", error }, evidence.error.message);
    }
    case "executed":
    case "counterexample_checked":
      return gradeExecuted(evidence);
  }
}
