import type { CanonicalRow, CanonicalValue } from "./canonical.ts";
import type { DbId } from "./ids.ts";

export interface ColumnSchema {
  readonly name: string;
  readonly sqlType: string;
  readonly kind: CanonicalValue["kind"];
  readonly notNull: boolean;
  readonly comment: string | null;
  readonly enumValues: readonly string[] | null;
  // A few real values of a text column too varied for enumValues, in the table's own order.
  readonly samples?: readonly string[];
}

export interface ForeignKey {
  readonly columns: readonly string[];
  readonly refSchema: string;
  readonly refTable: string;
  readonly refColumns: readonly string[];
}

export interface TableSchema {
  readonly schema: string;
  readonly name: string;
  readonly comment: string | null;
  readonly columns: readonly ColumnSchema[];
  readonly primaryKey: readonly string[];
  readonly foreignKeys: readonly ForeignKey[];
  // Each CHECK or unique rule as one statement in the dialect's own SQL, with %s for the table.
  // The grader never parses it. Only the dialect that rendered it runs it, on a synthetic copy.
  readonly ruleSql: readonly string[];
}

export interface SchemaCatalog {
  readonly dbId: DbId;
  readonly ddl: string;
  readonly tables: readonly TableSchema[];
}

export interface SyntheticTable {
  readonly table: TableSchema;
  readonly rows: readonly CanonicalRow[];
}

export type SyntheticInstance = readonly SyntheticTable[];
