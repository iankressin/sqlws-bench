import type { CanonicalTable, CanonicalValue } from "../types/canonical.ts";
import type { Result } from "../types/result.ts";
import { decodeJson } from "../types/json.ts";

const INTEGER = /^[+-]?\d+$/;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2}(?::?\d{2})?)?$/;
const REFERENCE_TOLERANCE = 1e-4;
const TRUTH: ReadonlyMap<string, boolean> = new Map([
  ["t", true],
  ["true", true],
  ["f", false],
  ["false", false],
]);

function timestampKey(text: string): string | null {
  const match = TIMESTAMP.exec(text);
  if (match === null) return null;
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  return `${match[1]} ${match[2]}${fraction === "" ? "" : `.${fraction}`}${match[4] ?? ""}`;
}

function close(expected: number, actual: number): boolean {
  return Math.abs(actual - expected) <= REFERENCE_TOLERANCE * (1 + Math.abs(expected));
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return close(a, b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  const left = Object.entries(a);
  const right = new Map(Object.entries(b));
  return (
    left.length === right.size && left.every(([k, v]) => right.has(k) && jsonEqual(v, right.get(k)))
  );
}

function parseJson(text: string): Result<unknown, string> {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { ok: false, error: "not JSON" };
  return decodeJson(trimmed);
}

// Each rule returns null when it does not apply to the pair; the first verdict wins.
const VALUE_RULES: readonly ((expected: string, actual: string) => boolean | null)[] = [
  (e, a) => (/^(null)?$/i.test(e) && /^(null)?$/i.test(a) ? true : null),
  (e, a) => {
    const [te, ta] = [TRUTH.get(e.toLowerCase()), TRUTH.get(a.toLowerCase())];
    return te === undefined || ta === undefined ? null : te === ta;
  },
  (e, a) => (INTEGER.test(e) && INTEGER.test(a) ? BigInt(e) === BigInt(a) : null),
  (e, a) => (NUMBER.test(e) && NUMBER.test(a) ? close(Number(e), Number(a)) : null),
  (e, a) => {
    const [te, ta] = [timestampKey(e), timestampKey(a)];
    return te === null || ta === null ? null : te === ta;
  },
  (e, a) => {
    const [je, ja] = [parseJson(e), parseJson(a)];
    return je.ok && ja.ok ? jsonEqual(je.value, ja.value) : null;
  },
];

// Mirrors dbolympics' own checker (docs/NUMERICS.md), with the reference value as `expected`.
function referenceValueMatches(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  for (const rule of VALUE_RULES) {
    const verdict = rule(expected, actual);
    if (verdict !== null) return verdict;
  }
  return false;
}

function timestampText(micros: bigint): string {
  const seconds = micros >= 0n ? micros / 1_000_000n : -((-micros + 999_999n) / 1_000_000n);
  const fraction = String(micros - seconds * 1_000_000n).padStart(6, "0");
  const iso = new Date(Number(seconds) * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}.${fraction}`;
}

function referenceText(value: CanonicalValue): string {
  switch (value.kind) {
    case "null":
      return "";
    case "bool":
      return value.value ? "t" : "f";
    case "float":
      return String(value.value);
    case "timestamp_utc":
      return timestampText(BigInt(value.value));
    case "int":
    case "decimal":
    case "text":
    case "bytes":
    case "date":
    case "json":
      return value.value;
  }
}

export function referenceMismatch(
  table: CanonicalTable,
  expected: readonly (readonly string[])[],
): string | null {
  if (table.rows.length !== expected.length) {
    return `${table.rows.length} rows, reference has ${expected.length}`;
  }
  for (const [i, row] of table.rows.entries()) {
    const want = expected[i] ?? [];
    const texts = row.map(referenceText);
    const bad = texts.findIndex((text, j) => !referenceValueMatches(want[j] ?? "", text));
    if (texts.length !== want.length || bad >= 0) {
      return `row ${i + 1}: ${JSON.stringify(texts)}, reference has ${JSON.stringify(want)}`;
    }
  }
  return null;
}
