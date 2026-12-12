import type { CanonicalValue } from "../../types.ts";
import { canonicalInterval } from "./interval.ts";
import { isList, isRecord } from "./parser.ts";

type CanonicalKind = CanonicalValue["kind"];

const INTERVAL_OID = 1186;
const KIND_BY_OID = new Map<number, CanonicalKind>([
  [16, "bool"],
  [17, "bytes"],
  [20, "int"],
  [21, "int"],
  [23, "int"],
  [26, "int"],
  [114, "json"],
  [700, "float"],
  [701, "float"],
  [1082, "date"],
  [1114, "timestamp_utc"],
  [1184, "timestamp_utc"],
  [1700, "decimal"],
  [3802, "json"],
]);

const TIMESTAMP_RE =
  /^(\d{4,})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)(?:\.(\d{1,6}))?(?:([+-])(\d\d)(?::(\d\d))?(?::(\d\d))?)?( BC)?$/;
const SECONDS_PER_DAY = 86_400;
const MICROS_PER_SECOND = 1_000_000n;

export function kindForOid(oid: number): CanonicalKind {
  return KIND_BY_OID.get(oid) ?? "text";
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const dayOfYear = Math.floor((153 * ((month + 9) % 12) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

function timestampValue(text: string): CanonicalValue {
  const match = TIMESTAMP_RE.exec(text);
  if (match === null) return { kind: "text", value: text };
  const [, year, month, day, hour, minute, second, fraction = "", sign, offH, offM, offS, bc] =
    match;
  const fullYear = bc === undefined ? Number(year) : 1 - Number(year);
  const offset =
    (Number(offH ?? 0) * 3600 + Number(offM ?? 0) * 60 + Number(offS ?? 0)) *
    (sign === "-" ? -1 : 1);
  const seconds =
    daysFromCivil(fullYear, Number(month), Number(day)) * SECONDS_PER_DAY +
    Number(hour) * 3600 +
    Number(minute) * 60 +
    Number(second) -
    offset;
  const micros = BigInt(seconds) * MICROS_PER_SECOND + BigInt(fraction.padEnd(6, "0"));
  return { kind: "timestamp_utc", value: micros.toString() };
}

function sortedJson(value: unknown): unknown {
  if (isList(value)) return value.map(sortedJson);
  if (!isRecord(value)) return value;
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : 1));
  return Object.fromEntries(keys.map((key) => [key, sortedJson(value[key])]));
}

function decimalValue(text: string): CanonicalValue {
  // numeric NaN and Infinity have no exact decimal form.
  if (!/^-?\d/.test(text)) return { kind: "float", value: Number(text) };
  return { kind: "decimal", value: text.includes(".") ? text.replace(/\.?0+$/, "") : text };
}

export const FROM_WIRE_TEXT: { readonly [K in CanonicalKind]: (text: string) => CanonicalValue } = {
  null: () => ({ kind: "null" }),
  bool: (text) => ({ kind: "bool", value: text === "t" }),
  int: (text) => ({ kind: "int", value: text }),
  decimal: decimalValue,
  float: (text) => ({ kind: "float", value: Number(text) }),
  text: (text) => ({ kind: "text", value: text }),
  bytes: (text) => ({ kind: "bytes", value: text.slice(2) }),
  date: (text) => ({ kind: "date", value: text }),
  timestamp_utc: timestampValue,
  json: (text) => ({ kind: "json", value: JSON.stringify(sortedJson(JSON.parse(text))) }),
};

// One interval span has many spellings, so its text is not a value until it is canonical.
export function wireReader(oid: number): (text: string) => CanonicalValue {
  if (oid === INTERVAL_OID) return (text) => ({ kind: "text", value: canonicalInterval(text) });
  return FROM_WIRE_TEXT[kindForOid(oid)];
}

export function wireCell(cell: unknown): Uint8Array | null {
  if (cell === null || cell instanceof Uint8Array) return cell;
  throw new Error(`Bun.SQL .raw() returned a ${typeof cell} cell instead of bytes`);
}
