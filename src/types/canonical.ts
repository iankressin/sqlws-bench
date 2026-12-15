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

const MICROS_PER_SECOND = 1_000_000n;
const SECONDS_PER_DAY = 86_400n;
const DAYS_PER_ERA = 146_097n;
const DAYS_FROM_ERA_START_TO_EPOCH = 719_468n;

const floorDiv = (a: bigint, b: bigint): bigint => (a - (((a % b) + b) % b)) / b;
const pad = (value: bigint, width: number): string => String(value).padStart(width, "0");

// The civil date of a day count from 1970-01-01, the inverse of the driver's daysFromCivil.
function civilDate(days: bigint): readonly [date: string, era: string] {
  const shifted = days + DAYS_FROM_ERA_START_TO_EPOCH;
  const era = floorDiv(shifted, DAYS_PER_ERA);
  const dayOfEra = shifted - era * DAYS_PER_ERA;
  const yearOfEra =
    (dayOfEra - dayOfEra / 1_460n + dayOfEra / 36_524n - dayOfEra / 146_096n) / 365n;
  const dayOfYear = dayOfEra - (365n * yearOfEra + yearOfEra / 4n - yearOfEra / 100n);
  const shiftedMonth = (5n * dayOfYear + 2n) / 153n;
  const day = dayOfYear - (153n * shiftedMonth + 2n) / 5n + 1n;
  const month = shiftedMonth < 10n ? shiftedMonth + 3n : shiftedMonth - 9n;
  const year = yearOfEra + era * 400n + (month <= 2n ? 1n : 0n);
  // PostgreSQL has no year 0: the year before 1 is 1 BC.
  const shown = year > 0n ? year : 1n - year;
  return [`${pad(shown, 4)}-${pad(month, 2)}-${pad(day, 2)}`, year > 0n ? "" : " BC"];
}

// Epoch microseconds as PostgreSQL's timestamp text in UTC, which every date and time type takes as
// input. A Date cannot do this: it ends at year 275760 and writes BC years with a sign.
export function timestampText(epochMicros: string, offset: "+00" | ""): string {
  const micros = BigInt(epochMicros);
  const seconds = floorDiv(micros, MICROS_PER_SECOND);
  const days = floorDiv(seconds, SECONDS_PER_DAY);
  const inDay = seconds - days * SECONDS_PER_DAY;
  const clock = [inDay / 3_600n, (inDay / 60n) % 60n, inDay % 60n].map((part) => pad(part, 2));
  const [date, era] = civilDate(days);
  const fraction = pad(micros - seconds * MICROS_PER_SECOND, 6);
  return `${date} ${clock.join(":")}.${fraction}${offset}${era}`;
}
