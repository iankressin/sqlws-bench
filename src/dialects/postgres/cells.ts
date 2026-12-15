import { type CanonicalValue, timestampText } from "../../types/canonical.ts";

// The text the loader casts to the column's type, or null for SQL NULL.
export function cellText(value: CanonicalValue): string | null {
  switch (value.kind) {
    case "null":
      return null;
    case "bool":
      return value.value ? "true" : "false";
    case "float":
      return String(value.value);
    case "bytes":
      return `\\x${value.value}`;
    case "timestamp_utc":
      return timestampText(value.value, "+00");
    case "int":
    case "decimal":
    case "text":
    case "date":
    case "json":
      return value.value;
  }
}
