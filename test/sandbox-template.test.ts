import { expect, test } from "bun:test";
import { describeSbx, SANDBOX_TEMPLATE } from "../src/sandbox/sbx.ts";

const digest = (digit: string): string => `sha256:${digit.repeat(64)}`;
const COLUMNS = [
  "REPOSITORY             TAG   DIGEST",
  `sqlbench-agents-base   v1    ${digest("a")}`,
  `sqlbench-agents        v0    ${digest("b")}`,
  `sqlbench-agents        v1    ${digest("1")}`,
];
const NAMES = [
  "IMAGE                     DIGEST",
  `sqlbench-agents-base:v1   ${digest("a")}`,
  `sqlbench-agents:v0        ${digest("b")}`,
  `sqlbench-agents:v1        ${digest("1")}`,
];

test.each([
  ["repository and tag columns", COLUMNS, digest("1")],
  ["name:tag column", NAMES, digest("1")],
  ["no row for the template", COLUMNS.slice(0, 3), `unresolved (${SANDBOX_TEMPLATE})`],
])("describeSbx records the digest of the exact template row (%s)", async (_, rows, expected) => {
  const listing = rows.join("\n");
  const run = (argv: readonly string[]): Promise<string> =>
    Promise.resolve(argv.includes("ls") ? listing : "sbx 0.56.0");
  expect(await describeSbx(run)).toEqual({ sbxVersion: "sbx 0.56.0", templateDigest: expected });
});
