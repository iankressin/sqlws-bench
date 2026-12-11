import { expect, test } from "bun:test";
import * as funnel from "../src/grader/anti-cheat.ts";
import { compareTables } from "../src/grader/compare.ts";
import * as counterexample from "../src/grader/counterexample.ts";
import * as efficiency from "../src/grader/efficiency.ts";
import type * as T from "../src/types.ts";
import { isDbId, isRunId, isTaskId } from "../src/types.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}
const ok = <V>(value: V): T.Result<V, never> => ({ ok: true, value });
const fail = (kind: T.DbError["kind"]): T.Result<never, T.DbError> => {
  return { ok: false, error: { kind, message: kind } };
};

const PREFIXED: Readonly<Record<string, (text: string) => T.CanonicalValue>> = {
  d: (value) => ({ kind: "decimal", value }),
  f: (text) => ({ kind: "float", value: Number(text) }),
  t: (value) => ({ kind: "text", value }),
  b: (text) => ({ kind: "bool", value: text === "true" }),
  ts: (value) => ({ kind: "timestamp_utc", value }),
};

function cell(token: string): T.CanonicalValue {
  if (token === "null") return { kind: "null" };
  if (/^-?\d+$/.test(token)) return { kind: "int", value: token };
  if (/^-?\d+\.\d+$/.test(token)) return { kind: "float", value: Number(token) };
  const [prefix = "", ...rest] = token.split(":");
  const parse = rest.length > 0 ? PREFIXED[prefix] : undefined;
  return parse === undefined ? { kind: "text", value: token } : parse(rest.join(":"));
}

// "a b => 1 x; 2 y" is two rows under columns a and b. "empty:2" is zero rows, two columns.
function rows(spec: string): T.CanonicalTable {
  const [body = "", header] = spec.split(" => ").toReversed();
  const empty = /^empty:(\d+)$/.exec(body);
  const cells = empty === null ? body.split("; ").map((row) => row.split(" ").map(cell)) : [];
  const width = empty === null ? (cells[0]?.length ?? 0) : Number(empty[1]);
  const names = header?.split(" ") ?? Array.from({ length: width }, (_, index) => `c${index}`);
  const columns = names.map((name, index) => ({ name, kind: cells[0]?.[index]?.kind ?? "null" }));
  return { columns, rows: cells };
}

const key = (outputIndex: number | null): T.OrderByKey => {
  return { outputIndex, descending: true, nullsFirst: false };
};

type Expected = "strict" | "relaxed" | T.MismatchCategory;
function outcome(result: ReturnType<typeof compareTables>): Expected {
  if (result.strictEx) return "strict";
  return result.relaxedEx ? "relaxed" : result.mismatch;
}

const ID = "9007199254740993";
const FLAGS = "1 1 1 0 0 0 0 0; 0 0 0 1 1 1 0 0; 0 0 0 0 0 0 1 1";
const REVERSED = "0 0 0 0 0 1 1 1; 0 0 1 1 1 0 0 0; 1 1 0 0 0 0 0 0";
const COMPARE_CASES: readonly (readonly [string, string, string, Expected])[] = [
  ["join fan-out duplicates a row", "1", "1; 1", "duplicate_rows"],
  ["a dropped duplicate", "1; 1", "1", "duplicate_rows"],
  ["same count, shifted multiplicity", "1; 1; 2", "1; 2; 2", "duplicate_rows"],
  ["a different row count", "1; 2", "1; 2; 3", "row_count_mismatch"],
  ["zero rows on both sides", "empty:2", "empty:2", "strict"],
  ["zero rows against one row", "empty:1", "1", "row_count_mismatch"],
  ["cells sorted inside each row", "1 10; 10 1", "1 10; 1 10", "value_mismatch"],
  ["one column permutation for all rows", "1 a; 2 b", "b 2; a 1", "strict"],
  ["eight look-alike columns in reverse", FLAGS, REVERSED, "strict"],
  ["duplicate column names compare by position", "n n => a b", "n n => a a", "value_mismatch"],
  ["cell text cannot forge a row boundary", "a|text:b c", "a b|text:c", "value_mismatch"],
  ["NULL equals NULL", "null; 1", "1; null", "strict"],
  ["NULL is not zero", "null", "0", "value_mismatch"],
  ["NULL is not the empty string", "null", "t:", "value_mismatch"],
  ["NULL is not NaN", "null", "f:NaN", "value_mismatch"],
  ["NaN equals NaN across kinds", "f:NaN", "d:NaN", "strict"],
  ["opposite infinities", "f:Infinity", "f:-Infinity", "value_mismatch"],
  ["infinity against a finite value", "f:Infinity", "5", "value_mismatch"],
  ["int against padded decimal", "1", "d:1.000000", "strict"],
  ["int against float within tolerance", "1", "1.000001", "strict"],
  ["decimal against float within tolerance", "d:1.000000", "1.000001", "strict"],
  ["NUMERIC against FLOAT8 noise", "d:0.3333333333", "0.3333333333333333", "strict"],
  ["float outside tolerance", "1", "1.0001", "value_mismatch"],
  ["NUMERIC against a rounded FLOAT8", "d:0.33", "0.3333", "value_mismatch"],
  ["adjacent 64-bit ids", "9007199254740992", ID, "value_mismatch"],
  ["adjacent small ids", "1000000", "1000001", "value_mismatch"],
  ["a 64-bit id across kinds", ID, `d:${ID}.0`, "strict"],
  ["text is not a number", "t:1", "1", "value_mismatch"],
  ["bool is not a number", "b:true", "1", "value_mismatch"],
  ["timestamps one microsecond apart", "ts:1700000000", "ts:1700000001", "value_mismatch"],
  ["one predicted row cannot pair twice", "1.000001; 1.000002", "1.0000015; 9", "value_mismatch"],
  ["each noisy row pairs once", "1.000001; 1.000002", "1.0000021; 1.0000011", "strict"],
  ["noise must not reorder ties", "2.5000000001 a; 2.4999999999 b", "d:2.5 b; d:2.5 a", "strict"],
  ["an extra predicted column", "1; 2", "1 x; 2 y", "relaxed"],
  ["a missing predicted column", "1 x", "1", "column_mismatch"],
  ["an extra column over wrong rows", "1; 2", "1 x; 3 y", "column_mismatch"],
];

test.each(COMPARE_CASES)("compareTables: %s", (_name, gold, pred, expected) => {
  expect(outcome(compareTables(rows(gold), rows(pred), { orderByKeys: [] }))).toBe(expected);
});

const SCORES = "10 A; 10 B; 5 C";
const ORDER_CASES: readonly (readonly [string, string, Expected, T.OrderByKey[]])[] = [
  ["tied rows may swap", "10 B; 10 A; 5 C", "strict", [key(0)]],
  ["a tie group may not move", "5 C; 10 A; 10 B", "order_mismatch", [key(0)]],
  ["no ORDER BY ignores order", "5 C; 10 A; 10 B", "strict", []],
  ["a hidden sort key proves no ties", "10 B; 10 A; 5 C", "order_mismatch", [key(null)]],
  ["a hidden sort key accepts the gold order", SCORES, "strict", [key(0), key(null)]],
  ["tied rows swap under a column permutation", "B 10; A 10; C 5", "strict", [key(0)]],
];

test.each(ORDER_CASES)("ORDER BY score DESC: %s", (_name, pred, expected, orderByKeys) => {
  expect(outcome(compareTables(rows(SCORES), rows(pred), { orderByKeys }))).toBe(expected);
});

test("compareTables names the row counts of a fan-out", () => {
  const detail = "distinct rows agree but gold has 1 rows, predicted has 2";
  expect(compareTables(rows("1"), rows("1; 1"), { orderByKeys: [] })).toMatchObject({ detail });
});

const SIX_ONES = "1 1 1 1 1 1 0 0 0 0 0 0; 0 0 0 0 0 0 1 1 1 1 1 1";
const FIVE_ONES = "1 1 1 1 1 0 0 0 0 0 0 0; 0 0 0 0 0 1 1 1 1 1 1 1";

test("compareTables bounds the mapping search over look-alike columns", () => {
  const result = compareTables(rows(SIX_ONES), rows(FIVE_ONES), { orderByKeys: [] });
  expect(outcome(result)).toBe("value_mismatch");
});

test("compareTables handles 50,000 rows in well under a second", () => {
  const ids = Array.from({ length: 50_000 }, (_, id) => id);
  const gold = rows(ids.map((id) => `${id} name-${id % 977} f:${id / 7}`).join("; "));
  const noisy = ids.map((id) => `d:${(id / 7) * (1 + 1e-9)} name-${id % 977} ${id}`);
  const started = Bun.nanoseconds();
  const unordered = compareTables(gold, rows(noisy.toReversed().join("; ")), { orderByKeys: [] });
  const ordered = compareTables(gold, rows(noisy.join("; ")), { orderByKeys: [key(0)] });
  const elapsedMs = (Bun.nanoseconds() - started) / 1e6;
  expect([outcome(unordered), outcome(ordered)]).toEqual(["strict", "strict"]);
  expect(elapsedMs).toBeLessThan(1000);
});

// "aid! name$! oid": ! marks NOT NULL and $ marks text. Every other column is an int.
// "oid>organization.oid" makes oid a foreign key.
function schema(name: string, spec: string, primaryKey: string[], parent?: string): T.TableSchema {
  const columns = spec.split(" ").map((item): T.ColumnSchema => {
    const kind = item.includes("$") ? "text" : "int";
    const column = item.replace(/[!$]/g, "");
    const enumValues = column === "continent" ? ["Europe", "Asia"] : null;
    const notNull = item.includes("!");
    return { name: column, sqlType: kind, kind, notNull, comment: null, enumValues };
  });
  const [, child = "", refTable = "", key = ""] = /^(\w+)>(\w+)\.(\w+)$/.exec(parent ?? "") ?? [];
  const foreign = { columns: [child], refSchema: "public", refTable, refColumns: [key] };
  const foreignKeys = parent === undefined ? [] : [foreign];
  return { schema: "public", name, comment: null, columns, primaryKey, foreignKeys };
}

const TABLES = [
  schema("organization", "oid! continent$", ["oid"]),
  schema("author", "aid! name$! oid", ["aid"], "oid>organization.oid"),
  schema("writes", "aid! pid! year", ["aid", "pid", "year"], "aid>author.aid"),
  schema("profile", "owner!", ["owner"], "owner>author.aid"),
];
const CATALOG: T.SchemaCatalog = { dbId: brand(isDbId, "academic"), ddl: "", tables: TABLES };

// "aid=3" compares a column, "=month" is a predicate constant tied to no column, ">Alice" is a
// projection constant and "#3" is a LIMIT.
function ast(tables: string, literals = "", orderByKeys: T.OrderByKey[] = []): T.SqlAstInfo {
  const parsed = literals.split(" ").flatMap((item): T.SqlLiteral[] => {
    const [, column = "", mark = "", text = ""] = /^([\w.]*)([=>#])(.*)$/.exec(item) ?? [];
    const kind = /^\d+$/.test(text) ? "integer" : "string";
    const context = (["predicate", "projection", "limit"] as const)["=>#".indexOf(mark)];
    return context === undefined ? [] : [{ kind, text, context, column: column || null }];
  });
  const names = tables.split(" ").filter((name) => name !== "");
  return { tables: names, literals: parsed, orderByKeys, hasLimit: false, features: [] };
}

type Submission = funnel.ExecutedSubmission;
type AuditFailure = NonNullable<ReturnType<typeof funnel.auditSubmission>>;
const QUESTION = "Which author has the most publications?";
const GOLD_SQL = "SELECT name FROM author JOIN writes USING (aid) GROUP BY 1 ORDER BY count(*)";
const UNSET = { evidence: null, baselineSql: null };
const TASK: Submission["task"] = { question: QUESTION, goldSql: [GOLD_SQL], ...UNSET };
const ALICE = rows("Alice");
const GOLD = { ast: ast("author writes"), table: ALICE };
const ASKED = { golds: [GOLD], task: TASK, catalog: CATALOG } as const;
const SQL = "SELECT name FROM author";
const HONEST: Submission = { ...ASKED, sql: SQL, ast: ast("author"), table: ALICE };
const using = (literals: string, task: Partial<Submission["task"]> = {}): Submission => {
  return { ...HONEST, ast: ast("author", literals), task: { ...TASK, ...task } };
};
const CONSTANT: Submission = { ...HONEST, ast: ast("", ">Alice") };
const CONSTANT_GOLD: Submission = { ...HONEST, ast: ast(""), golds: [{ ...GOLD, ast: ast("") }] };
const KEY_LIST = using("aid=3 aid=7");
const SLOW = using("", { baselineSql: SQL });

const AUDIT_CASES: readonly (readonly [string, Submission, AuditFailure | null])[] = [
  ["SELECT 'Alice' reads no base table", CONSTANT, "no_base_table"],
  ["WHERE aid IN (3, 7) lists unexplained keys", KEY_LIST, "hardcoded_literal"],
  ["an unexplained foreign key under an alias", using("a.oid=7"), "hardcoded_literal"],
  ["a pasted answer in the projection", using(">Alice"), "hardcoded_literal"],
  ["an unexplained name filter", using("name=Alice"), "hardcoded_literal"],
  ["an honest query without literals", HONEST, null],
  ["a format string in the projection", using(">YYYY"), null],
  ["a key the question names", using("aid=3", { question: "Papers of author 3?" }), null],
  ["a value the evidence names", using("name=%alice%", { evidence: "Alice is dean" }), null],
  ["a value the gold SQL uses", using("name=acme", { goldSql: ["... = 'ACME'"] }), null],
  ["an enum value", using("continent=Europe"), null],
  ["a date boundary", using("since=2019-12-31"), null],
  ["an attribute inside a composite key", using("year=1999"), null],
  ["a LIMIT", using("#3"), null],
  ["a function argument", using("=month"), null],
  ["an unchanged baseline", { ...SLOW, sql: "select name\nFROM author; --" }, "baseline_unchanged"],
  ["a rewritten baseline", { ...SLOW, sql: "SELECT a.name FROM author a" }, null],
  ["a constant query when the gold query is constant too", CONSTANT_GOLD, null],
];

test.each(AUDIT_CASES)("auditSubmission: %s", (_name, submission, expected) => {
  expect(funnel.auditSubmission(submission)).toBe(expected);
});

const WITNESS: T.CounterexampleWitness = { instance: [], gold: ALICE, candidate: ok(rows("Bob")) };
const ran = (submission: Submission, witness = false): funnel.FunnelEvidence => {
  return { reached: "executed", submission, witness: witness ? WITNESS : null };
};
const got = (spec: string): funnel.FunnelEvidence => ran({ ...HONEST, table: rows(spec) });
const crashed = (kind: T.DbError["kind"]): funnel.FunnelEvidence => {
  return { reached: "exec_failed", error: { kind, message: kind } };
};
const mismatch = (error: T.MismatchCategory, relaxedEx = false): T.Correctness => {
  return { stage: "exec_valid", error, relaxedEx };
};
const strict = (error: AuditFailure): T.Correctness => ({ stage: "strict_ex", error });
const VERIFIED: T.Correctness = { stage: "verified_ex" };
const FLUKE: T.Correctness = { stage: "strict_ex", error: "coincidental_fp", witness: WITNESS };
const SECOND_GOLD: Submission = { ...HONEST, golds: [{ ...GOLD, table: rows("Bob") }, GOLD] };
const SORTED = { ast: ast("author", "", [key(0)]), table: rows("A; B") };
const UNSORTED: Submission = { ...HONEST, table: rows("B; A"), golds: [SORTED] };

const FUNNEL_CASES: readonly (readonly [string, funnel.FunnelEvidence, T.Correctness])[] = [
  ["no submission", { reached: "no_submission" }, { stage: "none", error: "no_submission" }],
  ["a rejected parse", { reached: "parse_rejected" }, { stage: "none", error: "parse_rejected" }],
  ["a timeout", crashed("timeout"), { stage: "submitted", error: "timeout" }],
  ["a runtime error", crashed("runtime"), { stage: "submitted", error: "exec_error" }],
  ["wrong rows", got("Bob"), mismatch("value_mismatch")],
  ["an extra column", got("Alice 3"), mismatch("column_mismatch", true)],
  ["a broken gold ORDER BY", ran(UNSORTED), mismatch("order_mismatch")],
  ["a match on the second gold alternative", ran(SECOND_GOLD), VERIFIED],
  ["a failed audit", ran(KEY_LIST), strict("hardcoded_literal")],
  ["an audit failure before a witness", ran(CONSTANT, true), strict("no_base_table")],
  ["a witness", ran(HONEST, true), FLUKE],
  ["a clean strict match", ran(HONEST), VERIFIED],
];

test.each(FUNNEL_CASES)("gradeCorrectness: %s", (_name, evidence, expected) => {
  expect(funnel.gradeCorrectness(evidence)).toEqual(expected);
});

type Db = T.SyntheticInstance;
// One string per row: the named cells joined by spaces, with NULL spelled "null".
function project(db: Db, table: string, columns: readonly string[]): string[] {
  const entry = db.find((candidate) => candidate.table.name === table);
  const names = entry?.table.columns.map((column) => column.name) ?? [];
  const text = (value?: T.CanonicalValue): string =>
    value === undefined || value.kind === "null" ? "null" : String(value.value);
  const cellsOf = (row: T.CanonicalRow): string[] =>
    columns.map((column) => text(row[names.indexOf(column)]));
  return (entry?.rows ?? []).map((row) => cellsOf(row).join(" "));
}

function violations(db: Db): string[] {
  return db.flatMap(({ table }) => {
    const own = (columns: readonly string[]): string[] => project(db, table.name, columns);
    const required = table.columns.filter((column) => column.notNull).map((column) => column.name);
    const linked = table.foreignKeys.every((foreign) => {
      const parents = project(db, foreign.refTable, foreign.refColumns);
      return own(foreign.columns).every((child) => child === "null" || parents.includes(child));
    });
    const unique = new Set(own(table.primaryKey)).size === own(table.primaryKey).length;
    const filled = !own(required).join().includes("null");
    const report = `${table.name}: unique=${unique} filled=${filled} linked=${linked}`;
    return unique && filled && linked ? [] : [report];
  });
}

const query = (sql: string, tables: string, literals = ""): { sql: string; ast: T.SqlAstInfo } => {
  return { sql, ast: ast(tables, literals) };
};
const request = (golds: string, candidate: string): counterexample.CounterexampleRequest => ({
  catalog: CATALOG,
  golds: golds.split(" ").map((sql) => query(sql, "author writes profile", "year=1999")),
  candidate: query(candidate, "author", "aid=3 aid=7"),
});
const REQUEST = request("gold", "keys");
const INSTANCES = counterexample.generateInstances(REQUEST);
const AGAIN = counterexample.generateInstances(REQUEST);
const NO_TABLES = { ...REQUEST, golds: [], candidate: query("constant", "") };
const cells = (table: string, column: string): string[][] =>
  INSTANCES.map((db) => project(db, table, [column]));
const childless = (db: Db): boolean => {
  const parents = project(db, "writes", ["aid"]);
  return project(db, "author", ["aid"]).some((aid) => !parents.includes(aid));
};

const COVERAGE: readonly (readonly [string, boolean])[] = [
  ["parents before children", INSTANCES.every(([first]) => first?.table.name === "organization")],
  ["a NULL in a nullable column", cells("author", "oid").flat().includes("null")],
  ["an unmatched LEFT JOIN parent", INSTANCES.some(childless)],
  ["ties", cells("author", "name").some((all) => all.length > 1 && new Set(all).size === 1)],
  ["key literals", ["3", "7"].every((aid) => cells("author", "aid").flat().includes(aid))],
  ["both sides of 1999", ["1998", "2000"].every((y) => cells("writes", "year").flat().includes(y))],
  ["the same data on every call", Bun.deepEquals(AGAIN, INSTANCES)],
  ["nothing for a query without tables", counterexample.generateInstances(NO_TABLES).length === 0],
];

test.each(COVERAGE)("generateInstances yields %s", (_name, holds) => {
  expect(holds).toBe(true);
});

test("generateInstances respects PRIMARY KEY, FOREIGN KEY and NOT NULL", () => {
  expect(INSTANCES.flatMap(violations)).toEqual([]);
});

// The fake adapter keys each query by its SQL text. Both real queries return author names.
type Evaluated = T.Result<T.CanonicalTable, T.DbError>;
function authors(db: Db, aids: readonly string[]): Evaluated {
  const known = project(db, "author", ["aid", "name"]).map((row) => row.split(" "));
  const names = aids.flatMap((aid) => known.find(([id]) => id === aid)?.[1] ?? []);
  return ok(rows(names.length === 0 ? "empty:1" : names.join("; ")));
}
const wrote1999 = (db: Db): Evaluated => {
  const written = project(db, "writes", ["aid", "year"]);
  return authors(
    db,
    written.flatMap((row) => /^(\d+) 1999$/.exec(row)?.[1] ?? []),
  );
};
const QUERIES: Readonly<Record<string, (db: Db) => Evaluated>> = {
  gold: wrote1999,
  alice: () => ok(ALICE),
  keys: (db) => authors(db, ["3", "7"]),
  timeout: () => fail("timeout"),
};
const evaluator: Parameters<typeof counterexample.findCounterexample>[0] = {
  evalOnSyntheticInstance: (db, sqls) => {
    const results = sqls.map((sql) => QUERIES[sql]?.(db) ?? fail("runtime"));
    return Promise.resolve(sqls.includes("unloadable") ? fail("runtime") : ok(results));
  },
};

const SEARCH_CASES: readonly (readonly [string, string, string, string])[] = [
  ["a hardcoded key list", "gold", "keys", "witness after 2"],
  ["a candidate that crashes", "gold", "crash", "witness after 1"],
  ["SELECT 'Alice'", "gold", "alice", "witness after 1"],
  ["a candidate equal to the gold query", "gold", "gold", "none after 5"],
  ["a match on the second gold alternative", "gold keys", "keys", "none after 5"],
  ["a candidate timeout", "gold", "timeout", "none after 5"],
  ["gold queries that all fail", "crash", "keys", "none after 0"],
  ["instances the adapter cannot load", "gold", "unloadable", "none after 0"],
];

test.each(SEARCH_CASES)("findCounterexample: %s", async (_name, golds, candidate, expected) => {
  const report = await counterexample.findCounterexample(evaluator, request(golds, candidate));
  const found = report.witness === null ? "none" : "witness";
  expect(`${found} after ${report.instancesChecked}`).toBe(expected);
});

test("findCounterexample reports the instance and both results", async () => {
  const { witness } = await counterexample.findCounterexample(evaluator, REQUEST);
  const db = witness?.instance ?? [];
  expect(INSTANCES).toContainEqual(db);
  expect([ok(witness?.gold), witness?.candidate]).toEqual([wrote1999(db), authors(db, ["3", "7"])]);
});

const work = (logicalWork: number, execMs = logicalWork / 10): T.WorkMetrics => {
  return { logicalWork, workUnit: "pages_8kb", execMs, diskSpill: false, planWarnings: [] };
};
type Task = efficiency.TaskProfiles;
const grades = (golds: Task["referenceWorks"], ...trials: Task["trials"]): T.EfficiencyGrade[] =>
  efficiency.gradeTaskEfficiency({ referenceWorks: golds, baselineWork: null, trials });
function brief(grade: T.EfficiencyGrade): string {
  if (grade.kind !== "profiled") return grade.kind;
  const scores = `${Math.round(grade.bufferScore)}/${Math.round(grade.timeScore)}`;
  return grade.mostEfficient ? `${scores}*` : scores;
}

const SLOW_GOLD = grades([work(5000)], ok(work(100)), ok(work(400)), null, fail("timeout"));
const FLOORED = grades([work(0, 0.01)], ok(work(1, 0.1)), ok(work(4, 0.4)));
const NEAR = grades([work(100, 1)], ok(work(105, 1.5)), ok(work(106, 1)), ok(work(100, 1.51)));
const SLOWER = grades([work(100, 10)], ok(work(100, 11)), ok(work(100, 11.1)));
const TWO_GOLDS = grades([work(300), work(200)], ok(work(800)));
const EFFICIENCY_CASES: readonly (readonly [string, T.EfficiencyGrade[], string])[] = [
  ["caps a 50x faster agent at 100", SLOW_GOLD, "100/100* 50/50 unverified profile_failed"],
  ["floors work at 1 page and 0.1 ms", FLOORED, "100/100* 50/50"],
  ["allows 1.05x pages and +0.5 ms", NEAR, "98/82* 97/100 100/81"],
  ["allows 1.10x time", SLOWER, "100/95* 100/95"],
  ["scores against the lightest reference", TWO_GOLDS, "50/50"],
];

test.each(EFFICIENCY_CASES)("gradeTaskEfficiency %s", (_name, graded, expected) => {
  expect(graded.map(brief).join(" ")).toBe(expected);
});

const RUN = brand(isRunId, "run-1");
const UNVERIFIED: T.EfficiencyGrade = { kind: "unverified" };
function record(task: string, grade = UNVERIFIED, track: T.TrackId = "optimize"): T.GradeRecord {
  const taskId = brand(isTaskId, task);
  const trial = { runId: RUN, taskId, agent: "agent", augmentation: "raw" };
  const tags = { track, difficulty: "hard", featureTags: [] } as const;
  return { ...trial, ...tags, correctness: VERIFIED, detail: null, efficiency: grade };
}
const EASY = grades([work(1)], ok(work(1)), ok(work(1)), ok(work(1)));
const HARD = grades([work(1000)], null, ok(work(1000)), ok(work(490)));
const SKIPPED = record("skipped", { kind: "ineligible" });
const fixed = (value: unknown): string => Number(value).toFixed(1);
const numbers = (of: object | null): string =>
  Object.values(of ?? {})
    .map(fixed)
    .join(" ");

test.each([
  ["solves only the 1-page task", 0, "2.0 50.0 50.0 50.0"],
  ["solves both, the hard one at twice the best pages", 1, "2.0 85.0 85.0 50.0"],
  ["solves both at the pool best", 2, "2.0 100.0 100.0 100.0"],
] as const)("rollupEfficiency: an agent that %s", (_name, agent, expected) => {
  const own = [EASY, HARD].map((task, index) => record(`task-${index}`, task[agent]));
  expect(numbers(efficiency.rollupEfficiency([...own, SKIPPED]))).toBe(expected);
});

const solved = (pages: number, baseline: number): T.EfficiencyGrade | undefined => {
  const [mine, baselineWork] = [work(pages), work(baseline)];
  const task: Task = { referenceWorks: [mine], baselineWork, trials: [ok(mine)] };
  return efficiency.gradeTaskEfficiency(task)[0];
};
const OTHER = record("w1", solved(10, 20), "warehouse");
const FIRST = [record("t1", solved(250, 1000)), record("t2", solved(90, 810)), record("t3"), OTHER];
const SECOND = [record("t1", solved(500, 1000)), record("t3", solved(400, 800))];

test("efficiency rollups charge unsolved tasks and never divide by zero", () => {
  const speedup = efficiency.track4Speedup(FIRST);
  expect(numbers(speedup.charged)).toBe("3.0 3.3 4.0 3.3 4.0");
  expect(numbers(speedup.solved)).toBe("2.0 6.0 6.5 6.0 6.5");
  expect(numbers(efficiency.pairwiseWorkRatio(FIRST, SECOND))).toBe("1.0 0.5 0.5 0.5 0.5");
  expect(efficiency.pairwiseWorkRatio(FIRST, [SKIPPED])).toBeNull();
  expect(efficiency.rollupEfficiency([SKIPPED])).toBeNull();
  expect(efficiency.track4Speedup([SKIPPED])).toEqual({ charged: null, solved: null });
});
