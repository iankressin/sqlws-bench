import { expect, test } from "bun:test";
import { wireReader } from "../src/dialects/postgres/wire-values.ts";

const OID = { text: 25, json: 114, jsonb: 3802, bpchar: 1042, numerics: 1231, numrange: 3906 };
type Printed = readonly [oid: number, text: string];

// Each row holds two values as PostgreSQL prints them, and whether they are equal values.
const CASES: readonly (readonly [string, Printed, Printed, boolean])[] = [
  [
    "jsonb ids past 2^53",
    [OID.jsonb, '{"a": 9007199254740993}'],
    [OID.jsonb, '{"a": 9007199254740992}'],
    false,
  ],
  ["jsonb 1e400 is not null", [OID.jsonb, "[1e400]"], [OID.jsonb, "[null]"], false],
  ["json 1.0 and 1", [OID.json, '{"a": 1.0}'], [OID.jsonb, '{"a": 1}'], true],
  ["json 1.5e3 and 1500", [OID.json, "[1.5e3, -0]"], [OID.json, "[1500, 0]"], true],
  ["json key order", [OID.json, '{"b": 1, "a": 2}'], [OID.jsonb, '{"a": 2, "b": 1}'], true],
  ["char(3) padding", [OID.bpchar, "a  "], [OID.text, "a"], true],
  ["numeric[] scale", [OID.numerics, "{1.0,2.50,NULL}"], [OID.numerics, "{1,2.5,NULL}"], true],
  ["numeric[] values", [OID.numerics, "{1.0,2.50}"], [OID.numerics, "{1,2.6}"], false],
  ["numrange scale", [OID.numrange, "[1.0,5.50)"], [OID.numrange, "[1,5.5)"], true],
];

test.each(CASES)("%s", (_name, [leftOid, left], [rightOid, right], equal) => {
  const [a, b] = [wireReader(leftOid)(left), wireReader(rightOid)(right)];
  expect(Bun.deepEquals(a, b)).toBe(equal);
});
