// A PostgreSQL type by what a valid value of it is built from. Every name is the text format_type
// prints, so a part of one type is looked up the way the type itself is.
export type PgType =
  | { readonly shape: "base" }
  | { readonly shape: "enum"; readonly labels: readonly string[] }
  | { readonly shape: "array" | "domain" | "range" | "multirange"; readonly of: string };

export type PgTypes = ReadonlyMap<string, PgType>;

type Sample = (seed: number, modifiers: readonly number[]) => string;

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const SECONDS_PER_DAY = 86_400;
const FIRST_SAMPLE_MS = Date.UTC(2020, 0, 1);
const SAMPLE_DAYS = 3_650;
const SAMPLE_MINUTES = 5_000_000;
const MAX_FRACTION_DIGITS = 9;
const NAME_RE = /^(.+?)(?:\((-?\d+(?:,-?\d+)*)\))?( with(?:out)? time zone)?$/;

const hex = (value: number, digits: number): string => value.toString(16).padStart(digits, "0");
const byte = (seed: number, at: number): number => (seed >>> (8 * at)) & 255;
const instant = (ms: number): string => new Date(ms).toISOString().replace("T", " ").slice(0, 19);
const clock = (seed: number): string => instant((seed % SECONDS_PER_DAY) * 1_000).slice(11);
const bits = (seed: number): string => (seed >>> 0).toString(2);
// An explicit cast cuts a longer string, but text that is too long is not valid input.
function word(seed: number, [length]: readonly number[]): string {
  const text = seed.toString(36);
  return length === undefined ? text : text.slice(-length);
}

// numeric(p,s) holds p digits, s of them after the point, so the whole part has p - s.
function decimal(seed: number, [precision, scale = 0]: readonly number[]): string {
  if (precision === undefined) return `${seed}.5`;
  const fractionDigits = Math.min(Math.max(scale, 0), MAX_FRACTION_DIGITS);
  const wholeDigits = Math.min(Math.max(precision - scale, 0), MAX_FRACTION_DIGITS);
  const whole = seed % 10 ** wholeDigits;
  if (fractionDigits === 0) return String(whole);
  return `${whole}.${String(seed % 10 ** fractionDigits).padStart(fractionDigits, "0")}`;
}

const SAMPLES: ReadonlyMap<string, Sample> = new Map(
  Object.entries({
    smallint: (seed) => String(seed % 2 ** 15),
    integer: (seed) => String(seed % 2 ** 31),
    bigint: String,
    oid: String,
    numeric: decimal,
    real: (seed) => `${seed % 2 ** 20}.25`,
    "double precision": (seed) => `${seed}.25`,
    boolean: (seed) => (seed % 2 === 0 ? "true" : "false"),
    text: word,
    "character varying": word,
    character: word,
    name: word,
    uuid: (seed) => `00000000-0000-4000-8000-${hex(seed, 12)}`,
    date: (seed) => instant(FIRST_SAMPLE_MS + (seed % SAMPLE_DAYS) * MS_PER_DAY).slice(0, 10),
    "timestamp without time zone": (seed) =>
      instant(FIRST_SAMPLE_MS + (seed % SAMPLE_MINUTES) * MS_PER_MINUTE),
    "timestamp with time zone": (seed) =>
      `${instant(FIRST_SAMPLE_MS + (seed % SAMPLE_MINUTES) * MS_PER_MINUTE)}+00`,
    "time without time zone": clock,
    "time with time zone": (seed) => `${clock(seed)}+00`,
    interval: (seed) => `${seed % SAMPLE_MINUTES} minutes`,
    inet: (seed) => `10.${byte(seed, 2)}.${byte(seed, 1)}.${byte(seed, 0)}`,
    cidr: (seed) => `10.${byte(seed, 1)}.${byte(seed, 0)}.0/24`,
    macaddr: (seed) => `08:00:2b:${[2, 1, 0].map((at) => hex(byte(seed, at), 2)).join(":")}`,
    macaddr8: (seed) => `08:00:2b:ff:fe:${[2, 1, 0].map((at) => hex(byte(seed, at), 2)).join(":")}`,
    money: (seed) => `${seed % 10 ** 6}.50`,
    bit: (seed, [length = 1]) => bits(seed).padStart(length, "0").slice(-length),
    "bit varying": (seed, [length]) => bits(seed).slice(-(length ?? 32)),
    bytea: (seed) => `\\x${hex(seed, 8)}`,
    json: (seed) => `{"k":${seed}}`,
    jsonb: (seed) => `{"k":${seed}}`,
    xml: (seed) => `<v>${seed}</v>`,
    tsvector: (seed) => `w${seed}`,
    tsquery: (seed) => `w${seed}`,
    point: (seed) => `(${seed % 1_000},${seed % 7})`,
    box: (seed) => `((0,0),(${1 + (seed % 1_000)},1))`,
    circle: (seed) => `<(${seed % 1_000},0),1>`,
  }),
);

// Array elements and range bounds share one quoting: double quotes, with \ before " and \.
const quoted = (text: string): string => `"${text.replaceAll(/["\\]/g, "\\$&")}"`;

function baseSample(name: string, seed: number): string | null {
  const [, base = name, modifiers = "", zone = ""] = NAME_RE.exec(name) ?? [];
  const sample = SAMPLES.get(base.startsWith("interval") ? "interval" : `${base}${zone}`);
  if (sample === undefined) return null;
  return sample(seed, modifiers === "" ? [] : modifiers.split(",").map(Number));
}

// Text the server takes as a value of the named type, or null when this module knows no value of
// it. One seed always gives one text, so equal cells stay equal and a join still matches.
export function sampleText(types: PgTypes, name: string, seed: number): string | null {
  const type = types.get(name);
  if (type === undefined) return null;
  if (type.shape === "base") return baseSample(name, seed);
  if (type.shape === "enum") return type.labels[seed % Math.max(type.labels.length, 1)] ?? null;
  const part = sampleText(types, type.of, seed);
  if (part === null) return null;
  switch (type.shape) {
    case "domain":
      return part;
    case "array":
      return `{${quoted(part)}}`;
    case "range":
      return `[${quoted(part)},${quoted(part)}]`;
    case "multirange":
      return `{${part}}`;
  }
}

// FNV-1a, so the seed of a cell depends on its text alone.
export function seedOf(text: string): number {
  let hash = 0x811c9dc5;
  for (const octet of new TextEncoder().encode(text)) {
    hash = Math.imul(hash ^ octet, 0x01000193);
  }
  return hash >>> 0;
}
