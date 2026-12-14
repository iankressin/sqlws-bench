import type { CanonicalValue } from "../../types/canonical.ts";
import { canonicalInterval } from "./interval.ts";
import { isJsonList, isJsonObject } from "../../types/json.ts";

type CanonicalKind = CanonicalValue["kind"];

const INTERVAL_OID = 1186;
const BPCHAR_OID = 1042;
// Arrays and ranges of numbers print each number as the scalar does: int2[], int4[], int8[],
// float4[], float8[], numeric[], int4range, int8range and numrange.
const NUMBER_LIST_OIDS = new Set([1005, 1007, 1016, 1021, 1022, 1231, 3904, 3926, 3906]);
const MAX_PLAIN_JSON_ZEROS = 20;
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

class JsonNumber {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

// The same JSON number in any spelling, such as 1, 1.0 and 10e-1, gets the same text.
function canonicalJsonNumber(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (match === null) return text;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  const significant = digits.replace(/0+$/, "");
  if (significant === "") return "0";
  const scale = Number(exponent) - fraction.length + digits.length - significant.length;
  const point = significant.length + scale;
  if (scale > MAX_PLAIN_JSON_ZEROS || point < -MAX_PLAIN_JSON_ZEROS) {
    return `${sign}${significant}e${scale}`;
  }
  if (scale >= 0) return `${sign}${significant}${"0".repeat(scale)}`;
  if (point > 0) return `${sign}${significant.slice(0, point)}.${significant.slice(point)}`;
  return `${sign}0.${"0".repeat(-point)}${significant}`;
}

// JSON.parse would turn numbers into doubles, so the reviver keeps each number's source text.
function readJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: unknown): unknown => {
    const source = isJsonObject(context) ? context["source"] : undefined;
    const isNumber = typeof source === "string" && /^-?\d/.test(source);
    return isNumber ? new JsonNumber(canonicalJsonNumber(source)) : value;
  });
}

function canonicalJson(value: unknown): string {
  if (value instanceof JsonNumber) return value.text;
  if (isJsonList(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!isJsonObject(value)) return JSON.stringify(value);
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : 1));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const trimmedDecimal = (text: string): string => text.replace(/\.?0+$/, "");

function decimalValue(text: string): CanonicalValue {
  // numeric NaN and Infinity have no exact decimal form.
  if (!/^-?\d/.test(text)) return { kind: "float", value: Number(text) };
  return { kind: "decimal", value: text.includes(".") ? trimmedDecimal(text) : text };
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
  json: (text) => ({ kind: "json", value: canonicalJson(readJson(text)) }),
};

// One interval span has many spellings, so its text is not a value until it is canonical.
export function wireReader(oid: number): (text: string) => CanonicalValue {
  if (oid === INTERVAL_OID) return (text) => ({ kind: "text", value: canonicalInterval(text) });
  // char(n) pads with spaces that PostgreSQL ignores when it compares.
  if (oid === BPCHAR_OID) return (text) => ({ kind: "text", value: text.replace(/ +$/, "") });
  if (NUMBER_LIST_OIDS.has(oid)) {
    return (text) => ({ kind: "text", value: text.replace(/-?\d+\.\d+/g, trimmedDecimal) });
  }
  return FROM_WIRE_TEXT[kindForOid(oid)];
}

export function wireCell(cell: unknown): Uint8Array | null {
  if (cell === null || cell instanceof Uint8Array) return cell;
  throw new Error(`Bun.SQL .raw() returned a ${typeof cell} cell instead of bytes`);
}
