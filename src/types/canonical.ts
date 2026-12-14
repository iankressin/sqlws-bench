// int and decimal are exact decimal strings, timestamp_utc is epoch microseconds, bytes is hex.
type StringKind = "int" | "decimal" | "text" | "bytes" | "date" | "timestamp_utc" | "json";
export type CanonicalValue =
  | { readonly kind: "null" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: StringKind; readonly value: string };

export type CanonicalRow = readonly CanonicalValue[];

export interface CanonicalTable {
  readonly columns: readonly { readonly name: string; readonly kind: CanonicalValue["kind"] }[];
  readonly rows: readonly CanonicalRow[];
}
