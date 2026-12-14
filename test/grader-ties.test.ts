import { expect, test } from "bun:test";
import * as funnel from "../src/grader/anti-cheat.ts";
import * as counterexample from "../src/grader/counterexample.ts";
import type { CanonicalTable } from "../src/types/canonical.ts";
import { type DbId, isDbId } from "../src/types/ids.ts";
import type { Result } from "../src/types/result.ts";
import type {
  ColumnSchema,
  ForeignKey,
  SchemaCatalog,
  SyntheticInstance,
  SyntheticTable,
  TableSchema,
} from "../src/types/schema.ts";
import type { OrderByKey, SqlAstInfo, SqlLiteral } from "../src/types/sql-ast.ts";
import type { DbError } from "../src/types/dialect.ts";

type Db = SyntheticInstance;
type Evaluated = Result<CanonicalTable, DbError>;
type Outcome = counterexample.CounterexampleOutcome;
type Request = counterexample.CounterexampleRequest;
type Refuted = Extract<Outcome, { readonly kind: "refuted" }>;

const ok = <V>(value: V): Result<V, never> => ({ ok: true, value });
const fail = (kind: DbError["kind"]) => ({ ok: false, error: { kind, message: kind } }) as const;

const int = (name: string, notNull: boolean): ColumnSchema => {
  return { name, sqlType: "integer", kind: "int", notNull, comment: null, enumValues: null };
};
// The only place this file builds a TableSchema, so a new required field lands here once.
function tableSchema(
  name: string,
  columns: readonly ColumnSchema[],
  foreignKeys: readonly ForeignKey[] = [],
): TableSchema {
  return {
    schema: "public",
    name,
    comment: null,
    columns,
    primaryKey: ["id"],
    foreignKeys,
    ruleSql: [],
  };
}
const TO_T: ForeignKey = {
  columns: ["tid"],
  refSchema: "public",
  refTable: "t",
  refColumns: ["id"],
};
const NOTE_TABLE = tableSchema("note", [int("id", true), int("tid", true)], [TO_T]);
const TABLES = [tableSchema("t", [int("id", true), int("g", true), int("v", false)]), NOTE_TABLE];
const DB_ID = "ties";
if (!isDbId(DB_ID)) throw new Error(`invalid db id: ${DB_ID}`);
const CATALOG: SchemaCatalog = { dbId: DB_ID, ddl: "", tables: TABLES };

function cells(db: Db, table: string, column: string): (number | null)[] {
  const entry = db.find((candidate) => candidate.table.name === table);
  const at = entry?.table.columns.findIndex(({ name }) => name === column) ?? -1;
  return (entry?.rows ?? []).map((row) => {
    const value = row[at];
    return value?.kind === "int" ? Number(value.value) : null;
  });
}

interface Row {
  readonly id: number;
  readonly g: number;
  readonly v: number | null;
}
// The rows of t in the order the instance stores them, which is the order a scan reads them.
function stored(db: Db): Row[] {
  const [gs, vs] = [cells(db, "t", "g"), cells(db, "t", "v")];
  return cells(db, "t", "id").map((id, at) => ({ id: id ?? 0, g: gs[at] ?? 0, v: vs[at] ?? null }));
}

function table(names: readonly string[], values: readonly (readonly number[])[]): CanonicalTable {
  const columns = names.map((name) => ({ name, kind: "int" as const }));
  return {
    columns,
    rows: values.map((row) => row.map((n) => ({ kind: "int", value: String(n) }))),
  };
}
const ids = (rows: readonly Row[]): Evaluated =>
  ok(
    table(
      ["id"],
      rows.map(({ id }) => [id]),
    ),
  );
const ranks = (rows: readonly Row[], name: string, rank: (row: Row, at: number) => number) =>
  ok(
    table(
      ["id", name],
      rows.map((row, at) => [row.id, rank(row, at)]),
    ),
  );
// toSorted is stable, so tied rows keep the order the scan read them in.
const byG = (rows: readonly Row[]): Row[] => rows.toSorted((a, b) => a.g - b.g);
const idDesc = (rows: readonly Row[]): Row[] => rows.toSorted((a, b) => b.id - a.id);
// Of ids 1 to 5 this hash puts 4 first, a row that neither the stored order nor its reverse leads.
const hash = ({ id }: Row): number => (2 * id) % 7;
const byHash = (rows: readonly Row[]): Row[] => rows.toSorted((a, b) => hash(a) - hash(b));
const firstIfV1 = (rows: readonly Row[]) =>
  ids(
    byG(rows)
      .slice(0, 1)
      .filter(({ v }) => v === 1),
  );
const numbered = (rows: readonly Row[]) => ranks(rows, "rn", (_row, at) => at + 1);
const share = (rows: readonly Row[]): Evaluated => {
  const others = rows.length - 1;
  return others === 0 ? fail("runtime") : ranks(rows, "pct", (_row, at) => (100 * at) / others);
};
const ranked = (db: Db): Evaluated =>
  ranks(stored(db), "rank", ({ g }) => 1 + stored(db).filter((o) => o.g < g).length);
const noted = (db: Db): Set<number | null> => new Set(cells(db, "note", "tid"));

// Each key fakes the SQL in its comment.
const QUERIES: Readonly<Record<string, (db: Db) => Evaluated>> = {
  // SELECT id FROM (SELECT * FROM t ORDER BY g LIMIT 1) AS s WHERE v = 1
  limited: (db) => firstIfV1(stored(db)),
  // The same over SELECT DISTINCT *, whose hash aggregate orders rows by value, not by storage.
  distinct: (db) => firstIfV1(idDesc(stored(db))),
  // The same over SELECT DISTINCT *, read in the order of its hash aggregate.
  hashed: (db) => firstIfV1(byHash(stored(db))),
  // SELECT id, row_number() OVER (ORDER BY g) AS rn FROM t
  numbered: (db) => numbered(byG(stored(db))),
  // The same over (SELECT * FROM t ORDER BY id DESC) AS s
  numberedDesc: (db) => numbered(byG(idDesc(stored(db)))),
  // SELECT id, rank() OVER (ORDER BY g) FROM t
  ranked,
  // The same WHERE (SELECT id FROM t LIMIT 1) = (SELECT max(id) FROM t)
  rankedIfMaxFirst: (db) => {
    const [first, ...rest] = stored(db);
    return rest.some(({ id }) => id > (first?.id ?? 0)) ? ranks([], "rank", () => 0) : ranked(db);
  },
  // SELECT id FROM t ORDER BY g, whose sort key is not an output column
  sorted: (db) => ids(byG(stored(db))),
  // SELECT id FROM t ORDER BY g, id DESC
  sortedDesc: (db) => ids(byG(idDesc(stored(db)))),
  // SELECT id, 100 * (row_number() OVER () - 1) / (count(*) OVER () - 1) FROM t
  share: (db) => share(stored(db)),
  // The same with OVER (ORDER BY id DESC)
  shareDesc: (db) => share(idDesc(stored(db))),
  // SELECT id, 100 * (row_number() OVER () - 1) / count(*) OVER () FROM t, one row off
  shareOff: (db) => {
    const rows = stored(db);
    return ranks(rows, "pct", (_row, at) => (100 * at) / rows.length);
  },
  // SELECT 100 / (id - 1) AS x FROM (SELECT * FROM t LIMIT 1) AS s
  firstId: (db) => {
    const [first] = stored(db);
    if (first?.id === 1) return fail("runtime");
    return ok(table(["x"], first === undefined ? [] : [[Math.trunc(100 / (first.id - 1))]]));
  },
  // SELECT id FROM t
  ids: (db) => ids(stored(db)),
  // SELECT id FROM t WHERE g = (SELECT g FROM t), whose subquery fails on a second row
  single: (db) => (stored(db).length > 1 ? fail("runtime") : ids(stored(db))),
  // SELECT id FROM t LIMIT 2
  firstTwo: (db) => ids(stored(db).slice(0, 2)),
  // SELECT id FROM t WHERE id IN ((SELECT min(id) FROM t), (SELECT max(id) FROM t))
  ends: (db) => {
    const all = stored(db).map(({ id }) => id);
    const end = (id: number): boolean => id === Math.min(...all) || id === Math.max(...all);
    return ids(stored(db).filter(({ id }) => end(id)));
  },
  // SELECT DISTINCT t.id FROM t JOIN note ON note.tid = t.id
  noted: (db) => ids(stored(db).filter(({ id }) => noted(db).has(id))),
  // SELECT id FROM t WHERE NOT EXISTS (SELECT FROM note WHERE note.tid = t.id)
  unnoted: (db) => ids(stored(db).filter(({ id }) => !noted(db).has(id))),
};

// Counts its calls. SQL it does not know fails on a missing table, and an instance that refuses
// matches fails to load.
function fakeAdapter(refuses: (db: Db) => boolean = () => false) {
  const adapter = {
    calls: 0,
    evalOnSyntheticInstance: (_dbId: DbId, db: Db, sqls: readonly string[]) => {
      adapter.calls += 1;
      const results = sqls.map((sql) => QUERIES[sql]?.(db) ?? fail("catalog"));
      return Promise.resolve(refuses(db) ? fail("runtime") : ok(results));
    },
  };
  return adapter;
}

const V_IS_1: SqlLiteral = { kind: "integer", text: "1", context: "predicate", column: "v" };
const HIDDEN_KEY: OrderByKey = { outputIndex: null, descending: false, nullsFirst: false };
function astOf(tables: string, literals: SqlLiteral[], keys: OrderByKey[] = []): SqlAstInfo {
  return {
    tables: tables.split(" "),
    literals,
    orderByKeys: keys,
    hasLimit: false,
    features: [],
    environmentReads: [],
  };
}
interface Shape {
  readonly tables?: string;
  readonly literals?: SqlLiteral[];
  readonly goldKeys?: OrderByKey[];
}
function ask(gold: string, candidate: string, shape: Shape = {}): Request {
  const { tables = "t", literals = [], goldKeys = [] } = shape;
  const goldAst = astOf("t", literals, goldKeys);
  const candidateAst = astOf(tables, literals);
  const golds = gold.split(" ").map((sql) => ({ sql, ast: goldAst }));
  return { catalog: CATALOG, golds, candidate: { sql: candidate, ast: candidateAst } };
}

// A candidate that reads only t and brings no literal leaves the floor: what the gold shapes.
const FLOOR = counterexample.generateInstances(ask("ids", "ids"));
const survived = (instancesChecked: number): Outcome => ({ kind: "survived", instancesChecked });
const unjudged = (reason: string): Outcome => ({ kind: "not_applicable", reason });
function refutedOn(gold: string, candidate: string, instance: Db = []): Refuted {
  const golden = QUERIES[gold]?.(instance);
  if (golden?.ok !== true) throw new Error(`${gold} does not run on the witness`);
  const result = QUERIES[candidate]?.(instance) ?? fail("catalog");
  const witness = { instance, gold: golden.value, candidate: result };
  return { kind: "refuted", witness, notes: [] };
}
const V1: Shape = { literals: [V_IS_1] };
const SORTED: Shape = { goldKeys: [HIDDEN_KEY] };
const NOTE: Shape = { tables: "t note" };
const RANKED = refutedOn("ranked", "numbered", FLOOR[1]);
const ROW_ORDER = unjudged("the gold result depends on row order");
const SHARED_FAILURE = unjudged(
  "the candidate failed where a gold query failed too: runtime: runtime",
);

const SHARE_OFF = refutedOn("share", "shareOff", FLOOR[1]);
const MAX_FIRST = refutedOn("ranked", "rankedIfMaxFirst", FLOOR[1]);
// Of six ids, only a fifth rotation stores the two ends first.
const PAST_CAP = refutedOn("firstTwo", "ends", FLOOR[4]);

// Each row ends with the evaluator calls: one per probe, and where the candidate diverged, one
// with every table reversed, one per rotation while a gold result moves, and one to read a witness.
const TIE_CASES: readonly (readonly [string, Request, Outcome, number])[] = [
  ["LIMIT 1 over ties against DISTINCT", ask("limited", "distinct", V1), survived(2), 8],
  [
    "LIMIT 1 over five ties against a hashed DISTINCT",
    ask("limited", "hashed", V1),
    survived(4),
    9,
  ],
  ["a candidate only a rotation past the cap would match", ask("firstTwo", "ends"), PAST_CAP, 25],
  ["row_number over ties against a subquery", ask("numbered", "numberedDesc"), survived(1), 9],
  ["row_number where the gold ranks ties alike", ask("ranked", "numbered"), RANKED, 4],
  ["ties a hidden sort key orders", ask("sorted", "sortedDesc", SORTED), survived(1), 9],
  ["a gold alternative that never runs", ask("ranked absent", "numbered"), RANKED, 4],
  ["a gold that numbers rows in stored order", ask("share", "shareDesc"), ROW_ORDER, 9],
  ["a candidate equal to the gold query", ask("limited", "limited", V1), survived(5), 5],
  ["a wrong candidate on rows numbered in stored order", ask("share", "shareOff"), SHARE_OFF, 7],
  [
    "a wrong candidate beside a gold that runs only reversed",
    ask("ranked firstId", "numbered"),
    RANKED,
    7,
  ],
  [
    "a candidate equal to a gold that runs only reversed",
    ask("share firstId", "firstId"),
    SHARED_FAILURE,
    5,
  ],
  [
    "a candidate right only when stored in reverse",
    ask("ranked share", "rankedIfMaxFirst"),
    MAX_FIRST,
    7,
  ],
  [
    "a candidate equal to a gold that fails past one row",
    ask("single ids", "single"),
    survived(1),
    5,
  ],
];

test.each(TIE_CASES)("findCounterexample on tied rows: %s", async (_name, asked, expected, n) => {
  const adapter = fakeAdapter();
  const outcome = await counterexample.findCounterexample(adapter, asked);
  expect([outcome, adapter.calls]).toEqual([expected, n]);
});

// This loader leaves the last row of t out, as a rule of the table might, and reads back what it
// kept. The witness must list those rows, since they are what both queries ran on.
test("findCounterexample stores the rows the loader kept in the witness", async () => {
  const kept = (db: Db): Db =>
    db.map(({ table: schema, rows }) => ({ table: schema, rows: rows.slice(0, -1) }));
  const readBack = (db: Db, sql: string): Evaluated | undefined => {
    const entry = db.find(({ table: { name } }) => sql === `SELECT * FROM "public"."${name}"`);
    return entry === undefined ? undefined : ok({ columns: entry.table.columns, rows: entry.rows });
  };
  const adapter: Parameters<typeof counterexample.findCounterexample>[0] = {
    evalOnSyntheticInstance: (_dbId, db, sqls) => {
      const loaded = kept(db);
      const run = (sql: string): Evaluated =>
        readBack(loaded, sql) ?? QUERIES[sql]?.(loaded) ?? fail("catalog");
      return Promise.resolve(ok(sqls.map(run)));
    },
  };
  const outcome = await counterexample.findCounterexample(adapter, ask("ids", "firstTwo"));
  expect(outcome).toEqual(refutedOn("ids", "firstTwo", kept(FLOOR[1] ?? [])));
});

// A grade file is JSON, which has no Infinity, so the float must not turn into another value there.
test("a witness with an infinite float reads back from JSON unchanged", async () => {
  const float = (value: number): Evaluated =>
    ok({ columns: [{ name: "x", kind: "float" }], rows: [[{ kind: "float", value }]] });
  const results: Readonly<Record<string, Evaluated>> = {
    up: float(Number.POSITIVE_INFINITY),
    down: float(Number.NEGATIVE_INFINITY),
  };
  const adapter: Parameters<typeof counterexample.findCounterexample>[0] = {
    evalOnSyntheticInstance: (_dbId, _db, sqls) =>
      Promise.resolve(ok(sqls.map((sql) => results[sql] ?? fail("catalog")))),
  };
  const outcome = await counterexample.findCounterexample(adapter, ask("up", "down"));
  const witness = outcome.kind === "refuted" ? outcome.witness : null;
  expect(witness?.gold.rows).toEqual([[{ kind: "text", value: "Infinity" }]]);
  expect(JSON.parse(JSON.stringify(witness))).toEqual(witness);
});

const TASK: funnel.ExecutedSubmission["task"] = {
  question: "Which ids?",
  goldSql: ["SELECT id FROM t"],
  evidence: null,
  baselineSql: null,
};
const ONE = table(["id"], [[1]]);
// The correctness error and the detail gradeCorrectness gives a strict match with this outcome.
function grade(asked: Request, outcome: Outcome): [string | null, string | null | undefined] {
  const golds = [{ ast: astOf("t", []), table: ONE }] as const;
  const submission = { ...asked.candidate, table: ONE, golds, task: TASK, catalog: CATALOG };
  const evidence = { reached: "counterexample_checked", submission, outcome } as const;
  const verdict = funnel.gradeCorrectness(evidence);
  const graded = verdict.kind === "graded" ? verdict : null;
  const error = graded !== null && "error" in graded.correctness ? graded.correctness.error : null;
  return [error, graded?.detail];
}

const ALSO_READS = "refuted on gold-only data; candidate also reads: public.note";
const DETAIL_CASES: readonly (readonly [string, Request, string | null])[] = [
  ["a floor witness while the candidate also reads note", ask("ids", "noted", NOTE), ALSO_READS],
  ["a witness on candidate-informed data", ask("ids", "unnoted", NOTE), null],
  ["a floor witness over the gold's own tables", ask("ranked", "numbered"), null],
];

test.each(DETAIL_CASES)("gradeCorrectness on %s", async (_name, asked, detail) => {
  const outcome = await counterexample.findCounterexample(fakeAdapter(), asked);
  expect([outcome.kind, ...grade(asked, outcome)]).toEqual(["refuted", "coincidental_fp", detail]);
});

const UNLOADED = "the reversed synthetic instance did not load: runtime: runtime";
const UNCHECKED = `row-order check could not run: ${UNLOADED}`;
const NOT_REVERSED = { kind: "row_order_unchecked", why: UNLOADED } as const;
const EMPTY_NOTE: SyntheticTable = { table: NOTE_TABLE, rows: [] };
const NOTE_WITNESS = refutedOn("ranked", "numbered", [...(FLOOR[1] ?? []), EMPTY_NOTE]);
const UNLOADED_CASES: readonly (readonly [string, Request, Refuted, string])[] = [
  ["a witness", ask("ranked", "numbered"), { ...RANKED, notes: [NOT_REVERSED] }, UNCHECKED],
  [
    "a floor witness while the candidate also reads note",
    ask("ranked", "numbered", NOTE),
    {
      ...NOTE_WITNESS,
      notes: [{ kind: "candidate_also_reads", tables: ["public.note"] }, NOT_REVERSED],
    },
    `${ALSO_READS}; ${UNCHECKED}`,
  ],
];

test.each(UNLOADED_CASES)(
  "findCounterexample keeps %s when the reversed instance does not load",
  async (_name, asked, expected, detail) => {
    const backwards = (db: Db): boolean =>
      stored(db).some(({ id }, at, all) => id < (all[at - 1]?.id ?? id));
    const adapter = fakeAdapter(backwards);
    const outcome = await counterexample.findCounterexample(adapter, asked);
    const graded = [outcome, adapter.calls, ...grade(asked, outcome)];
    expect(graded).toEqual([expected, 4, "coincidental_fp", detail]);
  },
);
