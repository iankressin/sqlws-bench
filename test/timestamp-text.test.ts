import { expect, test } from "bun:test";
import { referenceMismatch } from "../src/corpus/reference.ts";
import { cellText } from "../src/dialects/postgres/cells.ts";
import type { CanonicalValue } from "../src/types/canonical.ts";

// PostgreSQL 17 gave every pair; the first and last are the limits of its timestamp type.
test.each([
  ["-210866803200000000", "4714-11-24 00:00:00", ".000000", " BC"],
  ["-63517780800000000", "0044-03-15 12:00:00", ".000000", " BC"],
  ["-62135596800000000", "0001-01-01 00:00:00", ".000000", ""],
  ["253402300799999999", "9999-12-31 23:59:59", ".999999", ""],
  ["253402300800000000", "10000-01-01 00:00:00", ".000000", ""],
  ["9224318015999999999", "294276-12-31 23:59:59", ".999999", ""],
])("the loader and the reference check both read %p as %s%s%s", (value, seconds, fraction, era) => {
  const cell: CanonicalValue = { kind: "timestamp_utc", value };
  expect(cellText(cell)).toBe(`${seconds}${fraction}+00${era}`);

  const mismatch = (text: string) => referenceMismatch({ columns: [], rows: [[cell]] }, [[text]]);
  const full = `${seconds}${fraction}${era}`;
  expect(mismatch(full)).toBeNull();
  expect(mismatch(`${seconds}${fraction.replace(/\.?0+$/, "")}${era}`)).toBeNull();
  expect(mismatch("no timestamp")).toBe(`row 1: ["${full}"], reference has ["no timestamp"]`);
  expect(mismatch(`${seconds}.5${era}`)).not.toBeNull();
});
