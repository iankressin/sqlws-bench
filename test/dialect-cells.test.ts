import { expect, test } from "bun:test";
import { cellText } from "../src/dialects/postgres/cells.ts";

const MICROS_PER_MS = 1_000n;

// The loader sends a timestamp cell as text, and PostgreSQL has to read back the same instant.
test.each([
  ["0", "1970-01-01 00:00:00.000000+00"],
  ["1577927045123456", "2020-01-02 01:04:05.123456+00"],
  ["-1", "1969-12-31 23:59:59.999999+00"],
  [
    String(BigInt(Date.UTC(2024, 1, 29, 23, 59, 59)) * MICROS_PER_MS),
    "2024-02-29 23:59:59.000000+00",
  ],
  [String(BigInt(Date.UTC(1900, 2, 1)) * MICROS_PER_MS), "1900-03-01 00:00:00.000000+00"],
  ["-62167219200000000", "0001-01-01 00:00:00.000000+00 BC"],
  ["-62167219200000001", "0002-12-31 23:59:59.999999+00 BC"],
])("epoch microseconds %p are sent as %p", (value, text) => {
  expect(cellText({ kind: "timestamp_utc", value })).toBe(text);
});
