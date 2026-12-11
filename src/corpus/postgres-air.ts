import { mkdir } from "node:fs/promises";
import path from "node:path";
import { splitPgDump } from "./bird.ts";
import {
  brandDbId,
  brandTaskId,
  cached,
  globFiles,
  type IngestContext,
  jsonField,
  jsonString,
  quoteIdent,
  quoteLiteral,
  runChecked,
  type TaskDraft,
  type TrackIngest,
  writeScript,
} from "./manifest.ts";

const DUMP_ZIP_URL = "https://popsql-misc.s3.us-east-1.amazonaws.com/postgres_air_2024.sql.zip";
const DUMP_ZIP_NAME = "postgres_air_2024.sql.zip";
const UNZIP_TIMEOUT_MS = 20 * 60_000;
const EVAL_REPO = "timescale/text-to-sql-eval";
const DATASET_DIR = "datasets/postgres_air";
const CATALOG_FILE = "catalogs/default/postgres_air.yaml";
const DB_ID = brandDbId("postgres_air");

function describe(entry: unknown, where: string): string {
  return jsonString(entry, "description", where).replace(/\s+/g, " ").trim();
}

// The catalog is multi-document YAML: one header document, then one document per table.
export function postgresAirComments(yamlText: string): string[] {
  const documents: unknown = Bun.YAML.parse(yamlText);
  if (!Array.isArray(documents))
    throw new Error(`${CATALOG_FILE}: expected several YAML documents`);
  return documents.flatMap((doc: unknown) => {
    if (jsonField(doc, "type", CATALOG_FILE) !== "table") return [];
    const where = `${CATALOG_FILE} ${jsonString(doc, "name", CATALOG_FILE)}`;
    const table = `${quoteIdent(jsonString(doc, "schema", where))}.${quoteIdent(jsonString(doc, "name", where))}`;
    const columns = jsonField(doc, "columns", where);
    if (!Array.isArray(columns)) throw new Error(`${where}: expected a column list`);
    return [
      `COMMENT ON TABLE ${table} IS ${quoteLiteral(describe(doc, where))};`,
      ...columns.map((column: unknown) => {
        const name = quoteIdent(jsonString(column, "name", where));
        return `COMMENT ON COLUMN ${table}.${name} IS ${quoteLiteral(describe(column, where))};`;
      }),
    ];
  });
}

async function evalTasks(datasetDir: string): Promise<TaskDraft[]> {
  const files = await globFiles(path.join(datasetDir, "evals"), "*/eval.json");
  return Promise.all(
    files.map(async (file) => {
      const raw: unknown = await Bun.file(file).json();
      const dir = path.basename(path.dirname(file));
      if (jsonString(raw, "database", file) !== DB_ID)
        throw new Error(`${file}: unexpected database`);
      return {
        id: brandTaskId(`postgres_air:${dir}`),
        track: "warehouse",
        dbId: DB_ID,
        question: jsonString(raw, "question", file),
        evidence: null,
        goldSql: [jsonString(raw, "query", file)],
        baselineSql: null,
        difficulty: null,
        efficiency: "always",
        requiredTag: null,
        referenceRows: null,
        source: { repo: EVAL_REPO, path: `${DATASET_DIR}/evals/${dir}/eval.json`, id: dir },
      } satisfies TaskDraft;
    }),
  );
}

// The upstream S3 mirror now answers 403; an operator can drop the zip into the cache instead.
async function fetchDump(context: IngestContext, dir: string): Promise<string> {
  const zip = await cached(path.join(dir, DUMP_ZIP_NAME), async (tmp) => {
    try {
      await context.download(DUMP_ZIP_URL, tmp);
    } catch (cause) {
      throw new Error(`download ${DUMP_ZIP_URL} failed; place ${DUMP_ZIP_NAME} in ${dir}`, {
        cause,
      });
    }
  });
  const extracted = await cached(path.join(dir, "extracted"), (tmp) =>
    runChecked(context, {
      argv: ["unzip", "-q", "-o", zip, "-d", tmp],
      cwd: dir,
      timeoutMs: UNZIP_TIMEOUT_MS,
    }),
  );
  const dumps = await globFiles(extracted, "**/*.sql");
  const [dump, ...extra] = dumps;
  if (dump === undefined || extra.length > 0) {
    throw new Error(`${zip}: expected one .sql dump, found ${dumps.length}`);
  }
  return dump;
}

export async function ingestPostgresAir(context: IngestContext): Promise<TrackIngest> {
  const datasetDir = path.join(context.corpusDir, EVAL_REPO, DATASET_DIR);
  const dir = path.join(context.cacheDir, "postgres_air");
  const dump = await fetchDump(context, dir);
  const load = await cached(path.join(dir, "load.sql"), async (tmp) => {
    await mkdir(dir, { recursive: true });
    await splitPgDump(dump, new Map([[DB_ID, tmp]]), () => DB_ID);
  });
  const catalog = await Bun.file(path.join(datasetDir, CATALOG_FILE)).text();
  const comments = await writeScript(path.join(dir, "comments.sql"), postgresAirComments(catalog));
  return {
    databases: [{ dbId: DB_ID, scripts: [load, comments] }],
    tasks: await evalTasks(datasetDir),
    quarantined: [],
    notes: [],
  };
}
