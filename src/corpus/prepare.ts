import type * as T from "../types.ts";
import { ingestBird } from "./bird.ts";
import { ingestDefog } from "./defog.ts";
import {
  type Downloader,
  type IngestContext,
  type ProcessRunner,
  type Quarantine,
  quoteIdent,
  sha256Hex,
  type TaskDraft,
  type TrackIngest,
  writeTaskManifest,
} from "./manifest.ts";
import { ingestPostgresAir } from "./postgres-air.ts";
import { ingestTrack4 } from "./track4.ts";

const BUILD_DATABASE_TIMEOUT_MS = 2 * 60 * 60_000;
const GOLD_CAPS: T.ExecCaps = { timeoutMs: 5 * 60_000, maxRows: 100_000, maxBytes: 64 << 20 };
const COUNT_CAPS: T.ExecCaps = { timeoutMs: 5 * 60_000, maxRows: 1, maxBytes: 1 << 10 };
const HEADROOM_PROFILE: T.ProfileOptions = {
  warmupRuns: 1,
  measuredRuns: 3,
  timeoutMs: 5 * 60_000,
};
const HEADROOM_MIN_PAGES = 500;
const HEADROOM_MIN_EXEC_MS = 25;
const LARGE_TABLE_MIN_ROWS = 1000;
const CORE_QUOTA: Readonly<Record<T.TrackId, number>> = {
  functional: 30,
  dirty_schema: 70,
  warehouse: 50,
  optimize: 30,
};
const SMOKE_PER_TRACK = 5;
const DIFFICULTY_PERCENT: Readonly<Record<T.Difficulty, number>> = {
  simple: 15,
  moderate: 40,
  hard: 45,
};
const SPREAD_TAGS: readonly T.SqlFeatureTag[] = [
  "joins>=3",
  "window",
  "cte",
  "null_trap",
  "sargability",
  "subquery",
  "set_op",
  "case_agg",
  "ratio_div",
];
const HARD_TAGS: readonly T.SqlFeatureTag[] = ["joins>=3", "window", "cte"];

const INGESTERS: Readonly<Record<T.TrackId, (context: IngestContext) => Promise<TrackIngest>>> = {
  functional: ingestDefog,
  dirty_schema: ingestBird,
  warehouse: ingestPostgresAir,
  optimize: ingestTrack4,
};

export type Candidate = { readonly spec: Omit<T.TaskSpec, "profiles">; readonly core: boolean };

const INTEGER = /^[+-]?\d+$/;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?([+-]\d{2}(?::?\d{2})?)?$/;
const REFERENCE_TOLERANCE = 1e-4;
const TRUTH: ReadonlyMap<string, boolean> = new Map([
  ["t", true],
  ["true", true],
  ["f", false],
  ["false", false],
]);

function timestampKey(text: string): string | null {
  const match = TIMESTAMP.exec(text);
  if (match === null) return null;
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  return `${match[1]} ${match[2]}${fraction === "" ? "" : `.${fraction}`}${match[4] ?? ""}`;
}

function close(expected: number, actual: number): boolean {
  return Math.abs(actual - expected) <= REFERENCE_TOLERANCE * (1 + Math.abs(expected));
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") return close(a, b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return a === b;
  const left = Object.entries(a);
  const right = new Map(Object.entries(b));
  return (
    left.length === right.size && left.every(([k, v]) => right.has(k) && jsonEqual(v, right.get(k)))
  );
}

function parseJson(text: string): T.Result<unknown, string> {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { ok: false, error: "not JSON" };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (error) {
    return { ok: false, error: String(error) };
  }
}

// Each rule returns null when it does not apply to the pair; the first verdict wins.
const VALUE_RULES: readonly ((expected: string, actual: string) => boolean | null)[] = [
  (e, a) => (/^(null)?$/i.test(e) && /^(null)?$/i.test(a) ? true : null),
  (e, a) => {
    const [te, ta] = [TRUTH.get(e.toLowerCase()), TRUTH.get(a.toLowerCase())];
    return te === undefined || ta === undefined ? null : te === ta;
  },
  (e, a) => (INTEGER.test(e) && INTEGER.test(a) ? BigInt(e) === BigInt(a) : null),
  (e, a) => (NUMBER.test(e) && NUMBER.test(a) ? close(Number(e), Number(a)) : null),
  (e, a) => {
    const [te, ta] = [timestampKey(e), timestampKey(a)];
    return te === null || ta === null ? null : te === ta;
  },
  (e, a) => {
    const [je, ja] = [parseJson(e), parseJson(a)];
    return je.ok && ja.ok ? jsonEqual(je.value, ja.value) : null;
  },
];

// Mirrors dbolympics' own checker (docs/NUMERICS.md), with the reference value as `expected`.
function referenceValueMatches(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  for (const rule of VALUE_RULES) {
    const verdict = rule(expected, actual);
    if (verdict !== null) return verdict;
  }
  return false;
}

function timestampText(micros: bigint): string {
  const seconds = micros >= 0n ? micros / 1_000_000n : -((-micros + 999_999n) / 1_000_000n);
  const fraction = String(micros - seconds * 1_000_000n).padStart(6, "0");
  const iso = new Date(Number(seconds) * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}.${fraction}`;
}

function referenceText(value: T.CanonicalValue): string {
  switch (value.kind) {
    case "null":
      return "";
    case "bool":
      return value.value ? "t" : "f";
    case "float":
      return String(value.value);
    case "timestamp_utc":
      return timestampText(BigInt(value.value));
    case "int":
    case "decimal":
    case "text":
    case "bytes":
    case "date":
    case "json":
      return value.value;
  }
}

export function referenceMismatch(
  table: T.CanonicalTable,
  expected: readonly (readonly string[])[],
): string | null {
  if (table.rows.length !== expected.length) {
    return `${table.rows.length} rows, reference has ${expected.length}`;
  }
  for (const [i, row] of table.rows.entries()) {
    const want = expected[i] ?? [];
    const texts = row.map(referenceText);
    const bad = texts.findIndex((text, j) => !referenceValueMatches(want[j] ?? "", text));
    if (texts.length !== want.length || bad >= 0) {
      return `row ${i + 1}: ${JSON.stringify(texts)}, reference has ${JSON.stringify(want)}`;
    }
  }
  return null;
}

function apportion(quota: number): [T.Difficulty, number][] {
  const order: T.Difficulty[] = ["simple", "moderate", "hard"];
  const exact = order.map((d) => (quota * DIFFICULTY_PERCENT[d]) / 100);
  const counts = exact.map(Math.floor);
  const byRemainder = [0, 1, 2].sort((a, b) => ((exact[b] ?? 0) % 1) - ((exact[a] ?? 0) % 1));
  for (const i of byRemainder.slice(0, quota - counts.reduce((sum, n) => sum + n, 0))) {
    counts[i] = (counts[i] ?? 0) + 1;
  }
  return order.map((d, i) => [d, counts[i] ?? 0]);
}

// Orders tasks by hashed id, then deals them round-robin across their leading feature tag, so
// a quota draws from every tag before it repeats one, whatever order the input came in.
function spread(tasks: readonly Candidate[]): Candidate[] {
  const groups = new Map<number, Candidate[]>();
  const keyed = tasks.map((task) => [sha256Hex(task.spec.id), task] as const);
  for (const [, task] of keyed.sort(([a], [b]) => (a < b ? -1 : 1))) {
    const tag = SPREAD_TAGS.findIndex((t) => task.spec.featureTags.includes(t));
    const key = tag < 0 ? SPREAD_TAGS.length : tag;
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  const lanes = [...groups].sort(([a], [b]) => a - b).map(([, lane]) => lane);
  const longest = Math.max(0, ...lanes.map((lane) => lane.length));
  return Array.from({ length: longest }, (_, round) =>
    lanes.flatMap((lane) => lane[round] ?? []),
  ).flat();
}

function stratify(tasks: readonly Candidate[], quota: number): Candidate[] {
  const picked = apportion(quota).flatMap(([difficulty, count]) =>
    spread(tasks.filter((task) => task.spec.difficulty === difficulty)).slice(0, count),
  );
  const rest = spread(tasks.filter((task) => !picked.includes(task)));
  return [...picked, ...rest.slice(0, Math.max(0, quota - picked.length))];
}

export function assignProfiles(candidates: readonly Candidate[]): {
  readonly tasks: T.TaskSpec[];
  readonly shortfalls: string[];
} {
  const core = new Set<string>();
  const smoke = new Set<string>();
  const shortfalls: string[] = [];
  const tracks = [...new Set(candidates.map((c) => c.spec.track))].sort();
  for (const track of tracks) {
    const eligible = candidates.filter((c) => c.spec.track === track && c.core);
    const picked = stratify(eligible, CORE_QUOTA[track]);
    if (picked.length < CORE_QUOTA[track]) {
      shortfalls.push(`core: ${track} has ${picked.length} of ${CORE_QUOTA[track]} tasks`);
    }
    for (const c of picked) core.add(c.spec.id);
    for (const c of stratify(picked, SMOKE_PER_TRACK)) smoke.add(c.spec.id);
  }
  const tasks = candidates.map((c): T.TaskSpec => {
    const profiles: T.ExecutionProfile[] = [
      ...(smoke.has(c.spec.id) ? (["smoke"] as const) : []),
      ...(core.has(c.spec.id) ? (["core"] as const) : []),
      "full",
    ];
    return { ...c.spec, profiles };
  });
  return { tasks, shortfalls };
}

export interface PrepareOptions {
  readonly corpusDir: string;
  readonly cacheDir: string;
  readonly tasksFile: string;
  readonly tracks: readonly T.TrackId[];
}

export interface PrepareDeps {
  readonly adapter: T.DialectAdapter;
  readonly admin: T.DatabaseAdmin;
  readonly download: Downloader;
  readonly run: ProcessRunner;
}

export interface PrepareReport {
  readonly manifest: T.TaskManifest;
  readonly quarantined: readonly Quarantine[];
  readonly notes: readonly string[];
}

type Gold = { readonly ast: T.SqlAstInfo; readonly table: T.CanonicalTable };

async function runGold(
  adapter: T.DialectAdapter,
  draft: TaskDraft,
): Promise<T.Result<Gold, string>> {
  const results: Gold[] = [];
  for (const [i, sql] of draft.goldSql.entries()) {
    const parsed = await adapter.parseAndValidateSelect(sql);
    if (!parsed.ok) return { ok: false, error: `gold ${i + 1} rejected: ${parsed.error.message}` };
    const run = await adapter.executeReadOnly(draft.dbId, sql, GOLD_CAPS);
    if (!run.ok) return { ok: false, error: `gold ${i + 1} failed: ${run.error.message}` };
    if (run.value.truncated) return { ok: false, error: `gold ${i + 1} exceeds the result caps` };
    results.push({ ast: parsed.value, table: run.value.table });
  }
  const [primary] = results;
  return primary === undefined ? { ok: false, error: "no gold SQL" } : { ok: true, value: primary };
}

function bareName(table: string): string {
  return (table.split(".").at(-1) ?? table).replaceAll('"', "").toLowerCase();
}

async function tableRows(adapter: T.DialectAdapter, dbId: T.DbId): Promise<Map<string, number>> {
  const rows = new Map<string, number>();
  for (const table of (await adapter.introspectSchema(dbId)).tables) {
    const sql = `SELECT COUNT(*) FROM ${quoteIdent(table.schema)}.${quoteIdent(table.name)}`;
    const count = await adapter.executeReadOnly(dbId, sql, COUNT_CAPS);
    if (!count.ok) throw new Error(`${dbId}: ${sql} failed: ${count.error.message}`);
    const cell = count.value.table.rows[0]?.[0];
    rows.set(bareName(table.name), cell?.kind === "int" ? Number(cell.value) : 0);
  }
  return rows;
}

function deriveDifficulty(features: readonly T.SqlFeatureTag[]): T.Difficulty {
  if (features.length >= 3 || features.some((tag) => HARD_TAGS.includes(tag))) return "hard";
  return features.length > 0 ? "moderate" : "simple";
}

async function passesHeadroom(
  adapter: T.DialectAdapter,
  draft: TaskDraft,
): Promise<T.Result<void, string>> {
  const work = await adapter.profileEfficiency(
    draft.dbId,
    draft.baselineSql ?? draft.goldSql[0],
    HEADROOM_PROFILE,
  );
  if (!work.ok) return { ok: false, error: `baseline profile failed: ${work.error.message}` };
  const { logicalWork, execMs } = work.value;
  if (logicalWork >= HEADROOM_MIN_PAGES || execMs >= HEADROOM_MIN_EXEC_MS)
    return { ok: true, value: undefined };
  return { ok: false, error: `baseline below headroom: ${logicalWork} pages, ${execMs} ms` };
}

type Checked = { readonly gold: Gold; readonly features: readonly T.SqlFeatureTag[] };

async function gate(
  adapter: T.DialectAdapter,
  draft: TaskDraft,
): Promise<T.Result<Checked, string>> {
  const gold = await runGold(adapter, draft);
  if (!gold.ok) return gold;
  const expected = draft.referenceRows;
  const mismatch = expected === null ? null : referenceMismatch(gold.value.table, expected);
  if (mismatch !== null) return { ok: false, error: `reference mismatch: ${mismatch}` };
  const tagged = await adapter.parseAndValidateSelect(draft.baselineSql ?? draft.goldSql[0]);
  if (!tagged.ok) return { ok: false, error: `baseline rejected: ${tagged.error.message}` };
  const features = tagged.value.features;
  if (draft.requiredTag !== null && !features.includes(draft.requiredTag)) {
    return { ok: false, error: `query lacks the ${draft.requiredTag} tag` };
  }
  if (draft.track === "optimize") {
    const headroom = await passesHeadroom(adapter, draft);
    if (!headroom.ok) return headroom;
  }
  return { ok: true, value: { gold: gold.value, features } };
}

function toCandidate(draft: TaskDraft, checked: Checked, scansLargeTable: boolean): Candidate {
  const { referenceRows: _rows, requiredTag: _tag, efficiency, ...rest } = draft;
  const { gold, features } = checked;
  return {
    core: gold.table.rows.length > 0,
    spec: {
      ...rest,
      dialect: "postgres",
      difficulty: draft.difficulty ?? deriveDifficulty(features),
      featureTags: draft.track === "optimize" ? [...features, "rewrite"] : features,
      efficiencyEligible:
        efficiency === "always" || (efficiency === "large_tables" && scansLargeTable),
    },
  };
}

type TrackOutcome = {
  candidates: Candidate[];
  quarantined: Quarantine[];
  notes: readonly string[];
};

async function prepareTrack(
  ingest: TrackIngest,
  deps: PrepareDeps,
  rowsOf: (dbId: T.DbId) => Promise<ReadonlyMap<string, number>>,
): Promise<TrackOutcome> {
  for (const db of ingest.databases) {
    const files = db.scripts.map((script) => script.file);
    const built = await deps.admin.buildDatabase(db.dbId, files, BUILD_DATABASE_TIMEOUT_MS);
    if (!built.ok) throw new Error(`build ${db.dbId} failed: ${built.error.message}`);
  }
  const outcome: TrackOutcome = {
    candidates: [],
    quarantined: [...ingest.quarantined],
    notes: ingest.notes,
  };
  for (const draft of ingest.tasks) {
    const verdict = await gate(deps.adapter, draft);
    if (!verdict.ok) {
      outcome.quarantined.push({ id: draft.id, reason: verdict.error });
      continue;
    }
    const sizes = draft.efficiency === "large_tables" ? await rowsOf(draft.dbId) : new Map();
    const large = verdict.value.gold.ast.tables.some(
      (table) => (sizes.get(bareName(table)) ?? 0) > LARGE_TABLE_MIN_ROWS,
    );
    outcome.candidates.push(toCandidate(draft, verdict.value, large));
  }
  return outcome;
}

export async function prepareCorpus(
  options: PrepareOptions,
  deps: PrepareDeps,
): Promise<PrepareReport> {
  const context: IngestContext = { ...options, download: deps.download, run: deps.run };
  const sizes = new Map<T.DbId, Promise<ReadonlyMap<string, number>>>();
  const rowsOf = (dbId: T.DbId): Promise<ReadonlyMap<string, number>> => {
    const known = sizes.get(dbId) ?? tableRows(deps.adapter, dbId);
    sizes.set(dbId, known);
    return known;
  };
  const outcomes: TrackOutcome[] = [];
  for (const track of options.tracks) {
    outcomes.push(await prepareTrack(await INGESTERS[track](context), deps, rowsOf));
  }
  const { tasks, shortfalls } = assignProfiles(outcomes.flatMap((o) => o.candidates));
  return {
    manifest: await writeTaskManifest(options.tasksFile, tasks),
    quarantined: outcomes.flatMap((o) => o.quarantined),
    notes: [...outcomes.flatMap((o) => o.notes), ...shortfalls],
  };
}
