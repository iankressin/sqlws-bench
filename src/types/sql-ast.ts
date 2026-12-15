type ParsedFeatureTag =
  "joins>=3" | "window" | "cte" | "subquery" | "set_op" | "case_agg" | "ratio_div";
export type SqlFeatureTag = ParsedFeatureTag | "null_trap" | "sargability" | "rewrite";

// outputIndex is null when the sort expression is not an output column, so its ties are hidden,
// or when SELECT * hides the column's position. outputName then names it in the result header.
export interface OrderByKey {
  readonly outputIndex: number | null;
  readonly outputName?: string;
  readonly descending: boolean;
  readonly nullsFirst: boolean;
}

export interface SqlLiteral {
  readonly kind: "string" | "integer" | "decimal" | "boolean" | "null";
  readonly text: string;
  readonly context: "projection" | "predicate" | "limit" | "other";
  readonly column: string | null;
}

// environmentReads lists what the query reads besides table rows: the session, the catalogs,
// statistics, storage or its own text. Exploration may. A graded submission may not.
export interface SqlAstInfo {
  readonly tables: readonly string[];
  readonly orderByKeys: readonly OrderByKey[];
  readonly hasLimit: boolean;
  readonly literals: readonly SqlLiteral[];
  readonly features: readonly SqlFeatureTag[];
  readonly environmentReads: readonly string[];
}

export interface SqlRejection {
  readonly reason: "syntax" | "not_single_select" | "writes_or_locks" | "forbidden_function";
  readonly message: string;
}
