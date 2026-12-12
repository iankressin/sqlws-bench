const INTERVAL_RE =
  /^(?:(-?\d+) years?)?(?: ?([+-]?\d+) mons?)?(?: ?([+-]?\d+) days?)?(?: ?([+-]?)(\d+):(\d\d):(\d\d)(?:\.(\d{1,6}))?)?$/;
const MICROS_PER_SECOND = 1_000_000n;
const MICROS_PER_DAY = 86_400n * MICROS_PER_SECOND;
const DAYS_PER_MONTH = 30n;
const MICROS_PER_MONTH = DAYS_PER_MONTH * MICROS_PER_DAY;
const MONTHS_PER_YEAR = 12n;

const twoDigits = (value: bigint): string => String(value).padStart(2, "0");

function clockText(micros: bigint): string {
  const magnitude = micros < 0n ? -micros : micros;
  const seconds = magnitude / MICROS_PER_SECOND;
  const clock = [seconds / 3600n, (seconds / 60n) % 60n, seconds % 60n].map(twoDigits).join(":");
  const fraction = String(magnitude % MICROS_PER_SECOND).padStart(6, "0");
  const point = fraction === "000000" ? "" : `.${fraction.replace(/0+$/, "")}`;
  return `${micros < 0n ? "-" : ""}${clock}${point}`;
}

function spanText(span: bigint): string {
  const months = span / MICROS_PER_MONTH;
  const counts: readonly (readonly [bigint, string])[] = [
    [months / MONTHS_PER_YEAR, "year"],
    [months % MONTHS_PER_YEAR, "mon"],
    [(span % MICROS_PER_MONTH) / MICROS_PER_DAY, "day"],
  ];
  const parts = counts.flatMap(([count, unit]) =>
    count === 0n ? [] : [`${count} ${unit}${count === 1n ? "" : "s"}`],
  );
  const clock = span % MICROS_PER_DAY;
  if (clock !== 0n || parts.length === 0) parts.push(clockText(clock));
  return parts.join(" ");
}

// PostgreSQL compares intervals as one span that counts a month as 30 days and a day as 24 hours.
// Equal spans get one spelling, the one justify_interval prints, so equal intervals are equal text.
export function canonicalInterval(text: string): string {
  const match = INTERVAL_RE.exec(text);
  if (match === null) return text;
  const field = (index: number): bigint => BigInt(match[index] ?? 0);
  const days = (field(1) * MONTHS_PER_YEAR + field(2)) * DAYS_PER_MONTH + field(3);
  const clock =
    (field(5) * 3600n + field(6) * 60n + field(7)) * MICROS_PER_SECOND +
    BigInt((match[8] ?? "").padEnd(6, "0"));
  return spanText(days * MICROS_PER_DAY + (match[4] === "-" ? -clock : clock));
}
