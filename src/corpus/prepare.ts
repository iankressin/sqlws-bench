import type { CanonicalTable } from "../types/canonical.ts";
import type { DbId } from "../types/ids.ts";
import type { Result } from "../types/result.ts";
import type { SqlAstInfo, SqlFeatureTag } from "../types/sql-ast.ts";
import {
  type DatabaseAdmin,
  type DialectAdapter,
  type ExecCaps,
  type ProfileOptions,
  SUBMISSION_EXEC_TIMEOUT_MS,
  type WorkMetrics,
} from "../types/dialect.ts";
import type {
  Difficulty,
  ExecutionProfile,
  TaskManifest,
  TaskSpec,
  TrackId,
} from "../types/task.ts";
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
import { referenceMismatch } from "./reference.ts";
import { ingestTrack4 } from "./track4.ts";

const BUILD_DATABASE_TIMEOUT_MS = 2 * 60 * 60_000;
const GOLD_CAPS: ExecCaps = { timeoutMs: 5 * 60_000, maxRows: 100_000, maxBytes: 64 << 20 };
// goldSql[0] is the fastest gold. If the grader would cancel it, no submission can pass the task.
const FASTEST_GOLD_CAPS: ExecCaps = { ...GOLD_CAPS, timeoutMs: SUBMISSION_EXEC_TIMEOUT_MS };
const SLOW_FASTEST_GOLD = `gold 1 runs past the grader's ${SUBMISSION_EXEC_TIMEOUT_MS} ms submission limit`;
const COUNT_CAPS: ExecCaps = { timeoutMs: 5 * 60_000, maxRows: 1, maxBytes: 1 << 10 };
const HEADROOM_PROFILE: ProfileOptions = {
  warmupRuns: 1,
  measuredRuns: 3,
  timeoutMs: 5 * 60_000,
};
const ONE_WARM_RUN_PROFILE: ProfileOptions = { ...HEADROOM_PROFILE, measuredRuns: 1 };
const HEADROOM_MIN_PAGES = 500;
const GOLD_CONCURRENCY = 4;
const HEADROOM_MIN_EXEC_MS = 25;
const LARGE_TABLE_MIN_ROWS = 1000;
const CORE_QUOTA: Readonly<Record<TrackId, number>> = {
  functional: 30,
  dirty_schema: 70,
  warehouse: 50,
  optimize: 30,
};
const SMOKE_PER_TRACK = 5;
const DIFFICULTY_PERCENT: Readonly<Record<Difficulty, number>> = {
  simple: 15,
  moderate: 40,
  hard: 45,
};
const SPREAD_TAGS: readonly SqlFeatureTag[] = [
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
const HARD_TAGS: readonly SqlFeatureTag[] = ["joins>=3", "window", "cte"];

const INGESTERS: Readonly<Record<TrackId, (context: IngestContext) => Promise<TrackIngest>>> = {
  functional: ingestDefog,
  dirty_schema: ingestBird,
  warehouse: ingestPostgresAir,
  optimize: ingestTrack4,
};

export type Candidate = { readonly spec: Omit<TaskSpec, "profiles">; readonly core: boolean };

function apportion(quota: number): [Difficulty, number][] {
  const order: Difficulty[] = ["simple", "moderate", "hard"];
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
  readonly tasks: TaskSpec[];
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
  const tasks = candidates.map((c): TaskSpec => {
    const profiles: ExecutionProfile[] = [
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
  readonly tracks: readonly TrackId[];
}

export interface PrepareDeps {
  readonly adapter: DialectAdapter;
  readonly admin: DatabaseAdmin;
  readonly download: Downloader;
  readonly run: ProcessRunner;
}

export interface PrepareReport {
  readonly manifest: TaskManifest;
  readonly quarantined: readonly Quarantine[];
  readonly notes: readonly string[];
}

type Gold = { readonly ast: SqlAstInfo; readonly table: CanonicalTable };

async function runGold(adapter: DialectAdapter, draft: TaskDraft): Promise<Result<Gold, string>> {
  const results: Gold[] = [];
  for (const [i, sql] of draft.goldSql.entries()) {
    const parsed = await adapter.parseAndValidateSelect(sql);
    if (!parsed.ok) return { ok: false, error: `gold ${i + 1} rejected: ${parsed.error.message}` };
    const caps = i === 0 ? FASTEST_GOLD_CAPS : GOLD_CAPS;
    const run = await adapter.executeReadOnly(draft.dbId, sql, caps);
    if (!run.ok && i === 0 && run.error.kind === "timeout") {
      return { ok: false, error: SLOW_FASTEST_GOLD };
    }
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

async function tableRows(adapter: DialectAdapter, dbId: DbId): Promise<Map<string, number>> {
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

function deriveDifficulty(features: readonly SqlFeatureTag[]): Difficulty {
  if (features.length >= 3 || features.some((tag) => HARD_TAGS.includes(tag))) return "hard";
  return features.length > 0 ? "moderate" : "simple";
}

async function profileBaseline(
  adapter: DialectAdapter,
  draft: TaskDraft,
  options: ProfileOptions,
): Promise<Result<WorkMetrics, string>> {
  const sql = draft.baselineSql ?? draft.goldSql[0];
  const work = await adapter.profileEfficiency(draft.dbId, sql, options);
  return work.ok ? work : { ok: false, error: `baseline profile failed: ${work.error.message}` };
}

// A cold run can read a few more pages than a warm one, so the page check warms up as the full
// profile does; only the time half needs the full profile's three runs.
async function passesHeadroom(
  adapter: DialectAdapter,
  draft: TaskDraft,
): Promise<Result<void, string>> {
  const once = await profileBaseline(adapter, draft, ONE_WARM_RUN_PROFILE);
  if (!once.ok) return once;
  if (once.value.logicalWork >= HEADROOM_MIN_PAGES) return { ok: true, value: undefined };
  const warm = await profileBaseline(adapter, draft, HEADROOM_PROFILE);
  if (!warm.ok) return warm;
  const { logicalWork, execMs } = warm.value;
  if (logicalWork >= HEADROOM_MIN_PAGES || execMs >= HEADROOM_MIN_EXEC_MS)
    return { ok: true, value: undefined };
  return { ok: false, error: `baseline below headroom: ${logicalWork} pages, ${execMs} ms` };
}

type Checked = { readonly gold: Gold; readonly features: readonly SqlFeatureTag[] };
type Verdict = Result<Checked, string>;

async function gate(adapter: DialectAdapter, draft: TaskDraft): Promise<Verdict> {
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
  return { ok: true, value: { gold: gold.value, features } };
}

async function withHeadroom(
  adapter: DialectAdapter,
  draft: TaskDraft,
  verdict: Verdict,
): Promise<Verdict> {
  if (!verdict.ok || draft.track !== "optimize") return verdict;
  const headroom = await passesHeadroom(adapter, draft);
  return headroom.ok ? verdict : headroom;
}

async function mapLimit<A, B>(
  items: readonly A[],
  limit: number,
  work: (item: A) => Promise<B>,
): Promise<B[]> {
  const results: B[] = [];
  const queue = items.entries();
  const worker = async (): Promise<void> => {
    for (const [i, item] of queue) results[i] = await work(item);
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

type Gated = { readonly index: number; readonly draft: TaskDraft; readonly verdict: Verdict };

// Each database's gold checks run GOLD_CONCURRENCY at a time, then its gold reruns and baseline
// profiles run alone, so no timing runs under load. Defog's databases interleave, hence the sort.
async function gateAll(adapter: DialectAdapter, drafts: readonly TaskDraft[]): Promise<Gated[]> {
  const gated: Gated[] = [];
  for (const group of Map.groupBy(drafts.entries(), ([, draft]) => draft.dbId).values()) {
    const checked = await mapLimit(group, GOLD_CONCURRENCY, async ([index, draft]) => ({
      index,
      draft,
      verdict: await gate(adapter, draft),
    }));
    for (const item of checked) {
      // The other checks' load can push a gold 1 past the cap that it beats alone.
      const slow = !item.verdict.ok && item.verdict.error === SLOW_FASTEST_GOLD;
      const verdict = slow ? await gate(adapter, item.draft) : item.verdict;
      gated.push({ ...item, verdict: await withHeadroom(adapter, item.draft, verdict) });
    }
  }
  return gated.sort((a, b) => a.index - b.index);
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
  rowsOf: (dbId: DbId) => Promise<ReadonlyMap<string, number>>,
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
  for (const { draft, verdict } of await gateAll(deps.adapter, ingest.tasks)) {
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
  const sizes = new Map<DbId, Promise<ReadonlyMap<string, number>>>();
  const rowsOf = (dbId: DbId): Promise<ReadonlyMap<string, number>> => {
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
