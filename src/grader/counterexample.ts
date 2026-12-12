import type {
  CanonicalTable,
  CounterexampleWitness,
  DbError,
  DialectAdapter,
  Result,
  SchemaCatalog,
  SyntheticInstance,
  SyntheticTable,
} from "../types.ts";
import { compareTables } from "./compare.ts";
import { instancesOf, namedTables, type ParsedQuery, tablesToFill } from "./synthetic-instances.ts";

const SYNTHETIC_EVAL_TIMEOUT_MS = 10_000;

export interface CounterexampleRequest {
  readonly catalog: SchemaCatalog;
  readonly golds: readonly ParsedQuery[];
  readonly candidate: ParsedQuery;
}

// The tables a floor witness holds empty because only the candidate reads them, and why the
// row-order check could not run on the witness.
type WitnessNotes = {
  readonly candidateAlsoReads?: readonly [string, ...string[]];
  readonly rowOrderUnchecked?: string;
};

// survived counts the instances where the candidate matched a gold query and is never 0.
// not_applicable means no floor instance judged the candidate, so the candidate shaped nothing.
export type CounterexampleOutcome =
  | ({ readonly kind: "refuted"; readonly witness: CounterexampleWitness } & WitnessNotes)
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

// A handful of rows that the gold query handles gives an honest query no reason to fail or time
// out, so any candidate error there is a divergence. No gold result means no judgment.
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
  return { kind: "refuted", witness: { instance, gold: firstGold.table, candidate } };
}

const ran = (...results: (Evaluated | undefined)[]): CanonicalTable[] =>
  results.flatMap((result) => (result?.ok === true ? [result.value] : []));

// Tied rows let the stored order pick a query's answer. A gold alternative whose result moves in
// reverse storage excuses the divergence only when a candidate result matches one of its results.
function excusedByRowOrder(
  request: CounterexampleRequest,
  before: readonly Evaluated[],
  after: readonly Evaluated[],
): boolean {
  const candidates = ran(before[request.golds.length], after[request.golds.length]);
  return request.golds.some(({ ast }, index) => {
    const same = (gold: CanonicalTable, other: CanonicalTable): boolean =>
      compareTables(gold, other, { orderByKeys: ast.orderByKeys }).strictEx;
    const [first, second] = [before[index], after[index]];
    const stable = first?.ok === true && second?.ok === true && same(first.value, second.value);
    const golds = ran(first, second);
    return !stable && golds.some((gold) => candidates.some((candidate) => same(gold, candidate)));
  });
}

async function judgeBothOrders(
  evaluator: SyntheticEvaluator,
  request: CounterexampleRequest,
  instance: SyntheticInstance,
  before: readonly Evaluated[],
): Promise<InstanceVerdict> {
  const verdict = judgeInstance(request, instance, before);
  if (verdict.kind !== "refuted") return verdict;
  const reversed = instance.map(({ table, rows }) => ({ table, rows: rows.toReversed() }));
  const sqls = sqlsOf(request);
  const after = await evaluator.evalOnSyntheticInstance(reversed, sqls, SYNTHETIC_EVAL_TIMEOUT_MS);
  if (!after.ok) {
    const why = because("the reversed synthetic instance did not load", after.error);
    return { ...verdict, rowOrderUnchecked: why };
  }
  if (!excusedByRowOrder(request, before, after.value)) return verdict;
  return invalid("the gold result depends on row order");
}

async function judgeProbe(
  evaluator: SyntheticEvaluator,
  request: CounterexampleRequest,
  attempts: readonly SyntheticInstance[],
): Promise<InstanceVerdict> {
  const sqls = sqlsOf(request);
  let failure: DbError | undefined;
  for (const instance of attempts) {
    const load = await evaluator.evalOnSyntheticInstance(instance, sqls, SYNTHETIC_EVAL_TIMEOUT_MS);
    if (load.ok) return judgeBothOrders(evaluator, request, instance, load.value);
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
  return first === undefined ? refuted : { ...refuted, candidateAlsoReads: [first, ...rest] };
}

export async function findCounterexample(
  evaluator: SyntheticEvaluator,
  request: CounterexampleRequest,
): Promise<CounterexampleOutcome> {
  let instancesChecked = 0;
  let reason = "no query names a catalog table";
  for (const { kind, attempts } of probesFor(request)) {
    const verdict = await judgeProbe(evaluator, request, attempts);
    if (verdict.kind === "refuted") return kind === "floor" ? onFloor(verdict, request) : verdict;
    if (verdict.kind === "agrees") instancesChecked += 1;
    else if (kind === "floor") reason = verdict.reason;
  }
  return instancesChecked > 0
    ? { kind: "survived", instancesChecked }
    : { kind: "not_applicable", reason };
}
