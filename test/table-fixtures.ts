import type { CanonicalTable, CanonicalValue } from "../src/types/canonical.ts";

const PREFIXED: Readonly<Record<string, (text: string) => CanonicalValue>> = {
  d: (value) => ({ kind: "decimal", value }),
  f: (text) => ({ kind: "float", value: Number(text) }),
  t: (value) => ({ kind: "text", value }),
  b: (text) => ({ kind: "bool", value: text === "true" }),
  ts: (value) => ({ kind: "timestamp_utc", value }),
};

function cell(token: string): CanonicalValue {
  if (token === "null") return { kind: "null" };
  if (/^-?\d+$/.test(token)) return { kind: "int", value: token };
  if (/^-?\d+\.\d+$/.test(token)) return { kind: "float", value: Number(token) };
  const [prefix = "", ...rest] = token.split(":");
  const parse = rest.length > 0 ? PREFIXED[prefix] : undefined;
  return parse === undefined ? { kind: "text", value: token } : parse(rest.join(":"));
}

// "a b => 1 x; 2 y" is two rows under columns a and b. "empty:2" is zero rows, two columns.
export function rows(spec: string): CanonicalTable {
  const [body = "", header] = spec.split(" => ").toReversed();
  const empty = /^empty:(\d+)$/.exec(body);
  const cells = empty === null ? body.split("; ").map((row) => row.split(" ").map(cell)) : [];
  const width = empty === null ? (cells[0]?.length ?? 0) : Number(empty[1]);
  const names = header?.split(" ") ?? Array.from({ length: width }, (_, index) => `c${index}`);
  const columns = names.map((name, index) => ({ name, kind: cells[0]?.[index]?.kind ?? "null" }));
  return { columns, rows: cells };
}

export const key = (outputIndex: number | null) => ({
  outputIndex,
  descending: true,
  nullsFirst: false,
});
