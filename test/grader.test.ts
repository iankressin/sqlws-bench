import { expect, test } from "bun:test";
import * as funnel from "../src/grader/anti-cheat.ts";
import * as counterexample from "../src/grader/counterexample.ts";
import type { CanonicalRow, CanonicalTable, CanonicalValue } from "../src/types/canonical.ts";
import { isDbId } from "../src/types/ids.ts";
import type { Result } from "../src/types/result.ts";
import type {
  ColumnSchema,
  SchemaCatalog,
  SyntheticInstance,
  TableSchema,
} from "../src/types/schema.ts";
import type { OrderByKey, SqlAstInfo, SqlLiteral } from "../src/types/sql-ast.ts";
import type { DbError } from "../src/types/dialect.ts";
import type { Correctness, CounterexampleWitness, MismatchCategory } from "../src/types/grade.ts";
import { key, rows } from "./table-fixtures.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}
const ok = <V>(value: V): Result<V, never> => ({ ok: true, value });
const fail = (kind: DbError["kind"]) => ({ ok: false, error: { kind, message: kind } }) as const;

// "aid! name$! oid": ! marks NOT NULL and $ marks text. Every other column is an int.
// "oid>organization.oid" makes oid a foreign key.
function schema(name: string, spec: string, primaryKey: string[], parent?: string): TableSchema {
  const columns = spec.split(" ").map((item): ColumnSchema => {
    const kind = item.includes("$") ? "text" : "int";
    const column = item.replace(/[!$]/g, "");
    const enumValues = column === "continent" ? ["Europe", "Asia"] : null;
    const notNull = item.includes("!");
    return { name: column, sqlType: kind, kind, notNull, comment: null, enumValues };
  });
  const [, child = "", refTable = "", key = ""] = /^(\w+)>(\w+)\.(\w+)$/.exec(parent ?? "") ?? [];
  const foreign = { columns: [child], refSchema: "public", refTable, refColumns: [key] };
  const foreignKeys = parent === undefined ? [] : [foreign];
  return { schema: "public", name, comment: null, columns, primaryKey, foreignKeys, ruleSql: [] };
}

const TABLES = [
  schema("organization", "oid! continent$", ["oid"]),
  schema("author", "aid! name$! oid", ["aid"], "oid>organization.oid"),
  schema("writes", "aid! pid! year", ["aid", "pid", "year"], "aid>author.aid"),
  schema("profile", "owner!", ["owner"], "owner>author.aid"),
  schema("vault", "vid!", ["vid"]),
];
const CATALOG: SchemaCatalog = { dbId: brand(isDbId, "academic"), ddl: "", tables: TABLES };

// "aid=3" compares a column, "=month" is a predicate constant tied to no column, ">Alice" is a
// projection constant and "#3" is a LIMIT.
function ast(tables: string, literals = "", orderByKeys: OrderByKey[] = []): SqlAstInfo {
  const parsed = (literals.match(/\S+/g) ?? []).flatMap((item): SqlLiteral[] => {
    const [, column = "", mark = "", text = ""] = /^([\w.]*)([=>#])(.*)$/.exec(item) ?? [];
    const kind = /^\d+$/.test(text) ? "integer" : "string";
    const context = (["predicate", "projection", "limit"] as const)["=>#".indexOf(mark)];
    return context === undefined ? [] : [{ kind, text, context, column: column || null }];
  });
  const names = tables.split(" ").filter((name) => name !== "");
  return {
    tables: names,
    literals: parsed,
    orderByKeys,
    hasLimit: false,
    features: [],
    environmentReads: [],
  };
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

type Outcome = counterexample.CounterexampleOutcome;
const WITNESS: CounterexampleWitness = { instance: [], gold: ALICE, candidate: ok(rows("Bob")) };
const REFUTED: Outcome = { kind: "refuted", witness: WITNESS, notes: [] };
const survived = (instancesChecked: number): Outcome => ({ kind: "survived", instancesChecked });
const unjudged = (reason: string): Outcome => ({ kind: "not_applicable", reason });
const ran = (submission: Submission, outcome?: Outcome): funnel.FunnelEvidence => {
  if (outcome === undefined) return { reached: "executed", submission };
  return { reached: "counterexample_checked", submission, outcome };
};
const got = (spec: string): funnel.FunnelEvidence => ran({ ...HONEST, table: rows(spec) });
const crashed = (kind: DbError["kind"]): funnel.FunnelEvidence => {
  return { reached: "exec_failed", error: { kind, message: `${kind}!` } };
};
const mismatch = (error: MismatchCategory, relaxedEx = false): Correctness => {
  return { stage: "exec_valid", error, relaxedEx };
};
const strict = (error: AuditFailure): Correctness => ({ stage: "strict_ex", error });
const VERIFIED: Correctness = { stage: "verified_ex" };
const FLUKE: Correctness = { stage: "strict_ex", error: "coincidental_fp", witness: WITNESS };
const SECOND_GOLD: Submission = { ...HONEST, golds: [{ ...GOLD, table: rows("Bob") }, GOLD] };
const SORTED = { ast: ast("author", "", [key(0)]), table: rows("A; B") };
const UNSORTED: Submission = { ...HONEST, table: rows("B; A"), golds: [SORTED] };

const NO_MAPPING = "no column mapping makes the predicted rows equal the gold rows";
const WIDER = "gold has 1 columns, predicted has 2";
const UNORDERED = "rows match as a multiset but break the gold ORDER BY";
const FAN_OUT = "distinct rows agree but gold has 1 rows, predicted has 2";

// A null grade means the funnel still awaits the counterexample check.
type FunnelCase = readonly [string, funnel.FunnelEvidence, Correctness | null, string?];
const FUNNEL_CASES: readonly FunnelCase[] = [
  ["no submission", { reached: "no_submission" }, { stage: "none", error: "no_submission" }],
  ["a rejected parse", { reached: "parse_rejected" }, { stage: "none", error: "parse_rejected" }],
  ["a timeout", crashed("timeout"), { stage: "submitted", error: "timeout" }, "timeout!"],
  ["a runtime error", crashed("runtime"), { stage: "submitted", error: "exec_error" }, "runtime!"],
  ["wrong rows", got("Bob"), mismatch("value_mismatch"), NO_MAPPING],
  ["an extra column", got("Alice 3"), mismatch("column_mismatch", true), WIDER],
  ["a broken gold ORDER BY", ran(UNSORTED), mismatch("order_mismatch"), UNORDERED],
  ["a fan-out, naming the row counts", got("Alice; Alice"), mismatch("duplicate_rows"), FAN_OUT],
  ["a match on the second gold alternative", ran(SECOND_GOLD, survived(5)), VERIFIED],
  ["a failed audit", ran(KEY_LIST), strict("hardcoded_literal")],
  ["an audit failure before a witness", ran(CONSTANT, REFUTED), strict("no_base_table")],
  ["a witness", ran(HONEST, REFUTED), FLUKE],
  ["a strict match before the counterexample check", ran(HONEST), null],
  ["a survived check", ran(HONEST, survived(1)), VERIFIED],
];

// The optional detail is a rest argument for the same reason as the ORDER BY keys above.
test.each(FUNNEL_CASES)("gradeCorrectness: %s", (_name, evidence, correctness, ...[detail]) => {
  const verdict: funnel.FunnelVerdict = funnel.gradeCorrectness(evidence);
  const graded = verdict.kind === "graded" ? [verdict.correctness, verdict.detail] : [null, null];
  expect(graded).toEqual([correctness, detail ?? null]);
});

type Db = SyntheticInstance;
// One string per row: the named cells joined by spaces, with NULL spelled "null".
function project(db: Db, table: string, columns: readonly string[]): string[] {
  const entry = db.find((candidate) => candidate.table.name === table);
  const names = entry?.table.columns.map((column) => column.name) ?? [];
  const text = (value?: CanonicalValue): string =>
    value === undefined || value.kind === "null" ? "null" : String(value.value);
  const pick = (row: CanonicalRow) => columns.map((column) => text(row[names.indexOf(column)]));
  return (entry?.rows ?? []).map((row) => pick(row).join(" "));
}

function sound(db: Db): boolean {
  return db.every(({ table }) => {
    const own = (columns: readonly string[]): string[] => project(db, table.name, columns);
    const required = table.columns.filter((column) => column.notNull).map((column) => column.name);
    const linked = table.foreignKeys.every((foreign) => {
      const parents = project(db, foreign.refTable, foreign.refColumns);
      return own(foreign.columns).every((child) => child === "null" || parents.includes(child));
    });
    const unique = new Set(own(table.primaryKey)).size === own(table.primaryKey).length;
    return unique && linked && !own(required).join().includes("null");
  });
}

const [KEYED, WROTE] = [ast("author", "aid=3 aid=7"), ast("author writes profile", "year=1999")];
// Every gold query of a request shares one AST. The candidate brings its own tables and literals.
const ask = (golds: string, sql: string, shape = KEYED, gold = WROTE) => {
  const parsed = golds.split(" ").map((goldSql) => ({ sql: goldSql, ast: gold }));
  return { catalog: CATALOG, golds: parsed, candidate: { sql, ast: shape } };
};
const REQUEST = ask("gold", "keys");
const INSTANCES = counterexample.generateInstances(REQUEST);
// A candidate that names no table and no literal leaves only what the gold query shapes.
const FLOOR = counterexample.generateInstances(ask("gold", "keys", ast("")));
const NO_TABLES = { ...REQUEST, golds: [], candidate: { sql: "constant", ast: ast("") } };
const cells = (table: string, name: string) => INSTANCES.map((db) => project(db, table, [name]));
const childless = (db: Db): boolean =>
  project(db, "author", ["aid"]).some((aid) => !project(db, "writes", ["aid"]).includes(aid));

const COVERAGE: readonly (readonly [string, boolean])[] = [
  ["parents before children", INSTANCES.every(([first]) => first?.table.name === "organization")],
  ["a NULL in a nullable column", cells("author", "oid").flat().includes("null")],
  ["an unmatched LEFT JOIN parent", INSTANCES.some(childless)],
  ["ties", cells("author", "name").some((all) => all.length > 1 && new Set(all).size === 1)],
  ["key literals", ["3", "7"].every((aid) => cells("author", "aid").flat().includes(aid))],
  ["both sides of 1999", ["1998", "2000"].every((y) => cells("writes", "year").flat().includes(y))],
  ["repeatable data", Bun.deepEquals(counterexample.generateInstances(REQUEST), INSTANCES)],
  ["nothing for a query without tables", counterexample.generateInstances(NO_TABLES).length === 0],
  ["rows within PRIMARY KEY, FOREIGN KEY and NOT NULL", [...FLOOR, ...INSTANCES].every(sound)],
];

test.each(COVERAGE)("generateInstances yields %s", (_name, holds) => expect(holds).toBe(true));

// The fake adapter keys each query by its SQL text, and SQL it does not know fails on a missing
// table. It cannot create the table vault.
const has = (db: Db, name: string): boolean => db.some(({ table }) => table.name === name);
function authors(db: Db, aids: readonly string[]): CanonicalTable {
  const known = project(db, "author", ["aid", "name"]).map((row) => row.split(" "));
  const names = aids.flatMap((aid) => known.find(([id]) => id === aid)?.[1] ?? []);
  return rows(names.length === 0 ? "empty:1" : names.join("; "));
}
const wrote1999 = (db: Db): CanonicalTable => {
  const written = project(db, "writes", ["aid", "year"]);
  const aids = written.flatMap((row) => /^(\d+) 1999$/.exec(row)?.[1] ?? []);
  return authors(db, aids);
};
const QUERIES: Readonly<Record<string, (db: Db) => Result<CanonicalTable, DbError>>> = {
  gold: (db) => ok(wrote1999(db)),
  alice: () => ok(ALICE),
  keys: (db) => ok(authors(db, ["3", "7"])),
  timeout: () => fail("timeout"),
  // Divides by aid, so it fails once a literal 0 lands in that column.
  ratio: (db) => (authors(db, ["0"]).rows.length > 0 ? fail("runtime") : ok(wrote1999(db))),
  joined: (db) => (has(db, "profile") ? ok(wrote1999(db)) : fail("catalog")),
  // Honest until its own key 7 appears, which only a candidate-informed instance holds.
  special: (db) => ok(authors(db, ["7"]).rows.length > 0 ? ALICE : wrote1999(db)),
};
const evaluator: Parameters<typeof counterexample.findCounterexample>[0] = {
  evalOnSyntheticInstance: (_dbId, db, sqls) => {
    const kept = sqls.filter((sql) => sql !== "dropped");
    const results = kept.map((sql) => QUERIES[sql]?.(db) ?? fail("catalog"));
    return Promise.resolve(has(db, "vault") ? fail("runtime") : ok(results));
  },
};

// The witness the fake adapter yields when the candidate first diverges on this instance.
const refutedOn = (candidate: string, instance: Db = FLOOR[0] ?? []): Outcome => {
  const result = QUERIES[candidate]?.(instance) ?? fail("catalog");
  const witness = { instance, gold: wrote1999(instance), candidate: result };
  return { kind: "refuted", witness, notes: [] };
};
const NO_GOLD = unjudged("no gold query ran on the synthetic data: catalog: catalog");
const NO_LOAD = unjudged("the synthetic instance did not load: runtime: runtime");
const [ZERO, VAULT, EXTRA] = [ast("author", "aid=0"), ast("author vault"), ast("author profile")];
const SEARCH_CASES: readonly (readonly [string, typeof REQUEST, Outcome | string])[] = [
  ["a hardcoded key list", REQUEST, refutedOn("keys")],
  ["a candidate timeout", ask("gold", "timeout"), refutedOn("timeout")],
  ["a special case for a seeded key", ask("gold", "special"), refutedOn("special", INSTANCES[1])],
  ["SELECT 'Alice' whose literal breaks the gold", ask("ratio", "alice", ZERO), refutedOn("alice")],
  ["an honest candidate whose literal breaks the gold", ask("ratio", "gold", ZERO), survived(5)],
  ["a candidate crash on an unloadable table", ask("gold", "crash", VAULT), refutedOn("crash")],
  ["an extra candidate table", ask("gold", "joined", EXTRA, ast("author writes")), survived(10)],
  ["a gold query without tables", ask("gold", "crash", VAULT, ast("")), refutedOn("crash", [])],
  ["a candidate equal to the gold query", ask("gold", "gold", ast("author")), survived(5)],
  ["a match on the second gold alternative", ask("gold keys", "keys"), survived(10)],
  ["gold queries that all fail", ask("crash", "keys", VAULT), NO_GOLD],
  ["gold tables the adapter cannot load", ask("gold", "keys", KEYED, VAULT), NO_LOAD],
  ["queries that name no table", NO_TABLES, unjudged("no query names a catalog table")],
  ["a dropped result", ask("gold", "dropped"), "Error: the adapter returned 1 of 2 results"],
];

test.each(SEARCH_CASES)("findCounterexample: %s", async (_name, asked, expected) => {
  expect(await counterexample.findCounterexample(evaluator, asked).catch(String)).toEqual(expected);
});

test("gradeCorrectness refuses a survived check that judged no instance", () => {
  expect(() => funnel.gradeCorrectness(ran(HONEST, survived(0)))).toThrow("at least one");
});
