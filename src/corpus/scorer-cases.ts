import path from "node:path";
import type * as T from "../types.ts";
import { brandDbId, type GatedScript, quoteLiteral, writeScript } from "./manifest.ts";
import { gateScript } from "./postgres-air.ts";
import {
  readFlexPairs,
  readParsevalPairs,
  readSqleqPairs,
  type SqleqPair,
} from "./verify-datasets.ts";

const BUILD_SCHEMA_TIMEOUT_MS = 10 * 60_000;
const LIST_DATABASES_CAPS: T.ExecCaps = { timeoutMs: 10_000, maxRows: 10_000, maxBytes: 1 << 20 };
const QUOTE_TAG_BYTES = 8;
const SQLEQ_DB = brandDbId("scorer_sqleq");
const PARSEVAL_SCHEMA_DIR = "sfu-db/ParSEval/example/postgres/schema";
// ParSEval calls TPC-H tpch and ships its schema as dss.sql.
const PARSEVAL_SCHEMAS: Readonly<Record<string, readonly string[]>> = {
  dsb: ["dsb.sql", "dsb_ri.sql"],
  imdb_job: ["imdb_job.sql"],
  so: ["so.sql"],
  tpcds: ["tpcds.sql", "tpcds_ri.sql"],
  tpch: ["dss.sql", "dss_ri.sql"],
};

interface ScorerOptions {
  readonly corpusDir: string;
  readonly cacheDir: string;
}

interface ScorerDeps {
  readonly adapter: T.DialectAdapter;
  readonly admin: T.DatabaseAdmin;
}

// seedDb names a loaded database on which both queries can also run. equivalent is the label.
interface LabelledPair {
  readonly dataset: string;
  readonly id: string;
  readonly catalog: T.SchemaCatalog;
  readonly seedDb: T.DbId | null;
  readonly referenceSql: string;
  readonly candidateSql: string;
  readonly equivalent: boolean;
}

interface Loaded {
  readonly pairs: readonly LabelledPair[];
  readonly notes: readonly string[];
}

// FLEX labels answers to a question, not equivalence to gold, so only these labels are proofs.
// ParSEval's labels hold on its real data, not on every row its schema allows, so it only reports.
const PROVEN_DATASETS: readonly string[] = ["sqleq"];

const pairSchema = (index: number): string => `pair_${index}`;

// Each pair gets its own schema, and each setup statement its own DO block, so a statement that
// fails leaves only its own pair without tables.
function sqleqStatements(pairs: readonly SqleqPair[]): string[] {
  const bytes = crypto.getRandomValues(new Uint8Array(QUOTE_TAG_BYTES));
  const tag = `$sqlbench_${Buffer.from(bytes).toString("hex")}$`;
  return pairs.flatMap((pair, index) => {
    const guarded = pair.setup.map((statement) => {
      if (statement.includes(tag)) throw new Error(`${pair.file}: setup holds the quote tag`);
      const run = `EXECUTE ${quoteLiteral(statement)}`;
      return `DO ${tag} BEGIN ${run}; EXCEPTION WHEN OTHERS THEN NULL; END ${tag};`;
    });
    const schema = pairSchema(index);
    return [`CREATE SCHEMA ${schema};`, `SET search_path = ${schema};`, ...guarded];
  });
}

async function buildSchemaDb(
  deps: ScorerDeps,
  dbId: T.DbId,
  scripts: readonly GatedScript[],
): Promise<T.SchemaCatalog> {
  const files = scripts.map((script) => script.file);
  const built = await deps.admin.buildDatabase(dbId, files, BUILD_SCHEMA_TIMEOUT_MS);
  if (!built.ok) throw new Error(`build ${dbId} failed: ${built.error.message}`);
  return deps.adapter.introspectSchema(dbId);
}

async function sqleqPairs(options: ScorerOptions, deps: ScorerDeps): Promise<LabelledPair[]> {
  const pairs = await readSqleqPairs(options.corpusDir);
  const file = path.join(options.cacheDir, "sqleq.sql");
  const catalog = await buildSchemaDb(deps, SQLEQ_DB, [
    await writeScript(file, sqleqStatements(pairs)),
  ]);
  return pairs.map((pair, index) => ({
    dataset: "sqleq",
    id: pair.file,
    catalog: {
      ...catalog,
      tables: catalog.tables.filter((table) => table.schema === pairSchema(index)),
    },
    seedDb: null,
    referenceSql: pair.q1,
    candidateSql: pair.q2,
    equivalent: pair.truth === "equivalent",
  }));
}

async function parsevalPairs(options: ScorerOptions, deps: ScorerDeps): Promise<Loaded> {
  const rows = await readParsevalPairs(options.corpusDir);
  const catalogs = new Map<string, T.SchemaCatalog>();
  const notes: string[] = [];
  for (const database of new Set(rows.map((row) => row.database))) {
    const files = PARSEVAL_SCHEMAS[database];
    if (files === undefined) {
      notes.push(`parseval: no schema file is known for ${database}; its pairs are left out`);
      continue;
    }
    const scripts: GatedScript[] = [];
    for (const name of files) {
      const source = path.join(options.corpusDir, PARSEVAL_SCHEMA_DIR, name);
      scripts.push(await gateScript(source, path.join(options.cacheDir, "parseval", name)));
    }
    const dbId = brandDbId(`scorer_parseval_${database}`);
    catalogs.set(database, await buildSchemaDb(deps, dbId, scripts));
  }
  const pairs = rows.flatMap((row): LabelledPair[] => {
    const catalog = catalogs.get(row.database);
    if (catalog === undefined) return [];
    const id = `${row.database}:${row.valId}`;
    const sqls = { referenceSql: row.originalSql, candidateSql: row.rewrittenSql };
    return [
      { dataset: "parseval", id, catalog, seedDb: null, ...sqls, equivalent: row.equivalent },
    ];
  });
  return { pairs, notes };
}

// FLEX judges BIRD dev queries written for SQLite. They run only where prepare loaded the BIRD
// database, and only when PostgreSQL accepts the text once backticks become double quotes.
async function flexPairs(options: ScorerOptions, deps: ScorerDeps): Promise<Loaded> {
  const rows = await readFlexPairs(options.corpusDir);
  const listed = await deps.adapter.executeReadOnly(
    SQLEQ_DB,
    "SELECT datname FROM pg_database",
    LIST_DATABASES_CAPS,
  );
  if (!listed.ok) throw new Error(`listing databases failed: ${listed.error.message}`);
  const loaded = new Set(
    listed.value.table.rows.flatMap(([cell]) => (cell?.kind === "text" ? [cell.value] : [])),
  );
  const catalogs = new Map<string, T.SchemaCatalog>();
  const notes: string[] = [];
  for (const birdDb of new Set(rows.map((row) => row.birdDb))) {
    const dbId = brandDbId(`bird_${birdDb}`);
    if (loaded.has(dbId)) catalogs.set(birdDb, await deps.adapter.introspectSchema(dbId));
    else notes.push(`flex: ${dbId} is not loaded, so its pairs are left out; run prepare first`);
  }
  const pairs = rows.flatMap((row): LabelledPair[] => {
    const catalog = catalogs.get(row.birdDb);
    if (catalog === undefined || row.verdict === "split") return [];
    return [
      {
        dataset: "flex",
        id: `bird:${row.birdQuestionId}`,
        catalog,
        seedDb: catalog.dbId,
        referenceSql: row.goldSql.replaceAll("`", '"'),
        candidateSql: row.predictedSql.replaceAll("`", '"'),
        equivalent: row.verdict === "correct",
      },
    ];
  });
  return { pairs, notes };
}

// Builds a schema-only database for sqleq and for each ParSEval schema, so the scorer check
// needs nothing that prepare loads except the BIRD databases behind FLEX.
export async function loadScorerPairs(options: ScorerOptions, deps: ScorerDeps) {
  const sqleq = await sqleqPairs(options, deps);
  const parseval = await parsevalPairs(options, deps);
  const flex = await flexPairs(options, deps);
  return {
    pairs: [...flex.pairs, ...sqleq, ...parseval.pairs],
    notes: [...flex.notes, ...parseval.notes],
    provenDatasets: PROVEN_DATASETS,
  };
}
