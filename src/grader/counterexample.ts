import type { CanonicalRow, CanonicalTable, CanonicalValue } from "../types/canonical.ts";
import type { Result } from "../types/result.ts";
import type { SchemaCatalog, SyntheticInstance, SyntheticTable } from "../types/schema.ts";
import type { DbError, DialectAdapter } from "../types/dialect.ts";
import { compareTables } from "./compare.ts";
import { instancesOf, namedTables, type ParsedQuery, tablesToFill } from "./synthetic-instances.ts";
import type { CounterexampleWitness } from "../types/grade.ts";

const SYNTHETIC_EVAL_TIMEOUT_MS = 10_000;
// Bounds the extra calls on one diverging instance. With the stored order and the reverse, four
// rotations still let each row of a six-row table, the largest the generator makes, come first.
const MAX_ROW_ROTATIONS = 4;

export interface CounterexampleRequest {
  readonly catalog: SchemaCatalog;
  readonly golds: readonly ParsedQuery[];
  readonly candidate: ParsedQuery;
}

// The tables a floor witness holds empty because only the candidate reads them, and why the
// row-order check could not run on the witness.
type WitnessNote =
  | { readonly kind: "candidate_also_reads"; readonly tables: readonly [string, ...string[]] }
  | { readonly kind: "row_order_unchecked"; readonly why: string };

// survived counts the instances where the candidate matched a gold query and is never 0.
// not_applicable means no floor instance judged the candidate, so the candidate shaped nothing.
export type CounterexampleOutcome =
  | {
      readonly kind: "refuted";
      readonly witness: CounterexampleWitness;
      readonly notes: readonly WitnessNote[];
    }
  | { readonly kind: "survived"; readonly instancesChecked: number }
  | { readonly kind: "not_applicable"; readonly reason: string };

type Refuted = Extract<CounterexampleOutcome, { readonly kind: "refuted" }>;
type InstanceVerdict =
  Refuted | { readonly kind: "agrees" } | { readonly kind: "invalid"; readonly reason: string };

// The catalog and the gold queries alone shape a floor probe, so the candidate cannot make it
// invalid. An informed probe also takes the candidate's tables and literals, which adds coverage.
interface Probe {
  readonly kind: "floor" | "informed";
  // Tried in order until the loader accepts one.
  readonly attempts: readonly SyntheticInstance[];
}

type Evaluated = Result<CanonicalTable, DbError>;
type SyntheticEvaluator = Pick<DialectAdapter, "evalOnSyntheticInstance">;
type Evaluate = (
  instance: SyntheticInstance,
  sqls: readonly string[],
) => ReturnType<SyntheticEvaluator["evalOnSyntheticInstance"]>;

export function generateInstances(request: CounterexampleRequest): SyntheticInstance[] {
  const queries = [...request.golds, request.candidate];
  const tables = tablesToFill(request.catalog, queries);
  return tables.length === 0 ? [] : instancesOf(tables, queries);
}

// The floor adds the tables only the candidate names, left empty. When they do not load it goes
// without them, and the candidate's missing-table error then counts as a divergence.
function probesFor(request: CounterexampleRequest): Probe[] {
  const { catalog, golds, candidate } = request;
  const goldTables = tablesToFill(catalog, golds);
  const unfilled = namedTables(catalog, [candidate])
    .filter((table) => !goldTables.includes(table))
    .map((table): SyntheticTable => ({ table, rows: [] }));
  if (goldTables.length === 0 && unfilled.length === 0) return [];
  const floor = instancesOf(goldTables, golds);
  // An informed instance equal to its floor instance would only repeat the same evaluation.
  const informed = generateInstances(request).filter(
    (instance, index) => !Bun.deepEquals(instance, floor[index]),
  );
  return [
    ...floor.map((instance): Probe => {
      const attempts = unfilled.length === 0 ? [instance] : [[...instance, ...unfilled], instance];
      return { kind: "floor", attempts };
    }),
    ...informed.map((instance): Probe => ({ kind: "informed", attempts: [instance] })),
  ];
}

const because = (what: string, error?: DbError): string =>
  error === undefined ? what : `${what}: ${error.kind}: ${error.message}`;
const invalid = (what: string, error?: DbError): InstanceVerdict => {
  return { kind: "invalid", reason: because(what, error) };
};
const sqlsOf = ({ golds, candidate }: CounterexampleRequest): string[] => {
  return [...golds.map((gold) => gold.sql), candidate.sql];
};

// A handful of rows that every gold query handles gives an honest query no reason to fail or time
// out, so a candidate error there is a divergence. Where a gold query fails too, it is no witness.
function judgeInstance(
  request: CounterexampleRequest,
  instance: SyntheticInstance,
  results: readonly Evaluated[],
): InstanceVerdict {
  const queries = request.golds.length + 1;
  const candidate = results[request.golds.length];
  if (candidate === undefined) {
    throw new Error(`the adapter returned ${results.length} of ${queries} results`);
  }
  const golds = request.golds.flatMap((gold, index) => {
    const result = results[index];
    return result?.ok === true ? [{ table: result.value, orderByKeys: gold.ast.orderByKeys }] : [];
  });
  const [firstGold] = golds;
  if (firstGold === undefined) {
    const goldResults = results.slice(0, request.golds.length);
    const [error] = goldResults.flatMap((result) => (result.ok ? [] : [result.error]));
    return invalid("no gold query ran on the synthetic data", error);
  }
  const agrees =
    candidate.ok &&
    golds.some(
      ({ table, orderByKeys }) => compareTables(table, candidate.value, { orderByKeys }).strictEx,
    );
  if (agrees) return { kind: "agrees" };
  if (!candidate.ok && golds.length < request.golds.length) {
    return invalid("the candidate failed where a gold query failed too", candidate.error);
  }
  return { kind: "refuted", witness: { instance, gold: firstGold.table, candidate }, notes: [] };
}

const ran = (...results: (Evaluated | undefined)[]): CanonicalTable[] =>
  results.flatMap((result) => (result?.ok === true ? [result.value] : []));

type Rows = SyntheticTable["rows"];
interface RowOrder {
  readonly name: string;
  readonly instance: SyntheticInstance;
}

function rowOrders(instance: SyntheticInstance): RowOrder[] {
  const reorder = (name: string, order: (rows: Rows) => Rows): RowOrder => {
    return { name, instance: instance.map(({ table, rows }) => ({ table, rows: order(rows) })) };
  };
  const rotate = (turn: number) => (rows: Rows) => {
    const at = turn % Math.max(rows.length, 1);
    return [...rows.slice(at), ...rows.slice(0, at)];
  };
  const largest = Math.max(1, ...instance.map(({ rows }) => rows.length));
  const turns = Array.from({ length: Math.min(largest - 1, MAX_ROW_ROTATIONS) }, (_, at) => at + 1);
  return [
    reorder("the reversed synthetic instance", (rows) => rows.toReversed()),
    ...turns.map((turn) => reorder(`the synthetic instance rotated by ${turn}`, rotate(turn))),
  ];
}

type RowOrderReading = "stable" | "moved" | "excused";

// Tied rows let the stored order pick a query's answer. A gold alternative whose result moves
// across row orders excuses the divergence only when a candidate result matches one of its results.
function readRowOrders(
  request: CounterexampleRequest,
  orders: readonly (readonly Evaluated[])[],
): RowOrderReading {
  const candidates = ran(...orders.map((results) => results[request.golds.length]));
  const readings = request.golds.map(({ ast }, index): RowOrderReading => {
    const same = (gold: CanonicalTable, other: CanonicalTable): boolean =>
      compareTables(gold, other, { orderByKeys: ast.orderByKeys }).strictEx;
    const results = orders.map((evaluated) => evaluated[index]);
    const [first] = results;
    const alike = (result: Evaluated | undefined): boolean =>
      result?.ok === true && first?.ok === true
        ? same(first.value, result.value)
        : result?.ok !== true && first?.ok !== true;
    if (results.every(alike)) return "stable";
    const golds = ran(...results);
    const matched = golds.some((gold) => candidates.some((candidate) => same(gold, candidate)));
    return matched ? "excused" : "moved";
  });
  if (readings.includes("excused")) return "excused";
  return readings.includes("moved") ? "moved" : "stable";
}

// A gold that keeps one result in the stored and the reversed order costs no further call.
async function judgeRowOrders(
  evaluate: Evaluate,
  request: CounterexampleRequest,
  instance: SyntheticInstance,
  stored: readonly Evaluated[],
): Promise<InstanceVerdict> {
  const verdict = judgeInstance(request, instance, stored);
  if (verdict.kind !== "refuted") return verdict;
  const sqls = sqlsOf(request);
  const orders = [stored];
  for (const { name, instance: reordered } of rowOrders(instance)) {
    const run = await evaluate(reordered, sqls);
    if (!run.ok) {
      const why = because(`${name} did not load`, run.error);
      return { ...verdict, notes: [...verdict.notes, { kind: "row_order_unchecked", why }] };
    }
    orders.push(run.value);
    const reading = readRowOrders(request, orders);
    if (reading === "excused") return invalid("the gold result depends on row order");
    if (reading === "stable") return verdict;
  }
  return verdict;
}

async function judgeProbe(
  evaluate: Evaluate,
  request: CounterexampleRequest,
  attempts: readonly SyntheticInstance[],
): Promise<InstanceVerdict> {
  const sqls = sqlsOf(request);
  let failure: DbError | undefined;
  for (const instance of attempts) {
    const load = await evaluate(instance, sqls);
    if (load.ok) return judgeRowOrders(evaluate, request, instance, load.value);
    failure = load.error;
  }
  return invalid("the synthetic instance did not load", failure);
}

// A floor instance holds the tables outside the gold's key closure empty, where an honest join
// through an undeclared key finds no rows, so the grade names them.
function onFloor(refuted: Refuted, request: CounterexampleRequest): Refuted {
  const goldTables = tablesToFill(request.catalog, request.golds);
  const extra = refuted.witness.instance.filter(({ table }) => !goldTables.includes(table));
  const [first, ...rest] = extra.map(({ table }) => `${table.schema}.${table.name}`);
  if (first === undefined) return refuted;
  const note: WitnessNote = { kind: "candidate_also_reads", tables: [first, ...rest] };
  return { ...refuted, notes: [note, ...refuted.notes] };
}

function noteText(note: WitnessNote): string {
  switch (note.kind) {
    case "candidate_also_reads":
      return `refuted on gold-only data; candidate also reads: ${note.tables.join(", ")}`;
    case "row_order_unchecked":
      return `row-order check could not run: ${note.why}`;
  }
}

export function witnessDetail(notes: readonly WitnessNote[]): string | null {
  return notes.length === 0 ? null : notes.map(noteText).join("; ");
}

// A grade file is JSON, which has no Infinity, and its reader turns the null left in place of one
// into NaN. A witness spells an infinite float as PostgreSQL does, in text a loader casts back.
function storable(rows: readonly CanonicalRow[]): CanonicalRow[] {
  const spelled = (value: CanonicalValue): CanonicalValue =>
    value.kind === "float" && Math.abs(value.value) === Number.POSITIVE_INFINITY
      ? { kind: "text", value: String(value.value) }
      : value;
  return rows.map((row) => row.map(spelled));
}

function storableWitness(witness: CounterexampleWitness): CounterexampleWitness {
  const { instance, gold, candidate } = witness;
  const result = (table: CanonicalTable): CanonicalTable => {
    return { ...table, rows: storable(table.rows) };
  };
  return {
    instance: instance.map(({ table, rows }) => ({ table, rows: storable(rows) })),
    gold: result(gold),
    candidate: candidate.ok ? { ok: true, value: result(candidate.value) } : candidate,
  };
}

// The loader leaves out a row that breaks a rule and may store a cell in another spelling, so the
// witness holds the rows read back from the tables. An evaluator that cannot read them leaves it.
async function asStored(evaluate: Evaluate, refuted: Refuted): Promise<Refuted> {
  const { instance } = refuted.witness;
  // ISO SQL delimits a name with double quotes and doubles a quote inside it.
  const name = (text: string): string => `"${text.replaceAll('"', '""')}"`;
  const sqls = instance.map(
    ({ table }) => `SELECT * FROM ${name(table.schema)}.${name(table.name)}`,
  );
  const read = await evaluate(instance, sqls);
  const tables = read.ok ? ran(...read.value) : [];
  const stored = instance.map(({ table }, at) => ({ table, rows: tables[at]?.rows ?? [] }));
  const kept = tables.length === instance.length ? stored : instance;
  return { ...refuted, witness: storableWitness({ ...refuted.witness, instance: kept }) };
}

export async function findCounterexample(
  evaluator: SyntheticEvaluator,
  request: CounterexampleRequest,
): Promise<CounterexampleOutcome> {
  const { dbId } = request.catalog;
  const evaluate: Evaluate = (instance, sqls) =>
    evaluator.evalOnSyntheticInstance(dbId, instance, sqls, SYNTHETIC_EVAL_TIMEOUT_MS);
  let instancesChecked = 0;
  let reason = "no query names a catalog table";
  for (const { kind, attempts } of probesFor(request)) {
    const verdict = await judgeProbe(evaluate, request, attempts);
    if (verdict.kind === "refuted") {
      const witnessed = await asStored(evaluate, verdict);
      return kind === "floor" ? onFloor(witnessed, request) : witnessed;
    }
    if (verdict.kind === "agrees") instancesChecked += 1;
    else if (kind === "floor") reason = verdict.reason;
  }
  return instancesChecked > 0
    ? { kind: "survived", instancesChecked }
    : { kind: "not_applicable", reason };
}
