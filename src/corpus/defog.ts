import path from "node:path";
import {
  brandDbId,
  brandTaskId,
  csvRows,
  type DatabasePlan,
  type IngestContext,
  jsonField,
  jsonString,
  nonEmpty,
  quoteIdent,
  quoteLiteral,
  type TaskDraft,
  type TrackIngest,
  writeScript,
} from "./manifest.ts";
import { gateScript } from "./postgres-air.ts";
import { splitSqlStatements } from "./verify-datasets.ts";

const SQL_EVAL_REPO = "defog-ai/sql-eval";
const DEFOG_DATA_DIR = "defog-ai/defog-data/defog_data";
const QUESTION_FILES = ["questions_gen", "instruct_basic", "instruct_advanced"] as const;

function subsets<V>(items: readonly V[], size: number): V[][] {
  if (size === 0) return [[]];
  return items.flatMap((item, i) =>
    subsets(items.slice(i + 1), size - 1).map((rest) => [item, ...rest]),
  );
}

// Mirrors sql-eval's get_all_minimal_queries: `;` separates alternatives, and the first
// `{a, b}` expands to every non-empty column subset, which `GROUP BY {}` then repeats.
export function expandDefogGold(query: string): string[] {
  const expanded = splitSqlStatements(query).flatMap((alternative) => {
    const open = alternative.indexOf("{");
    const close = alternative.indexOf("}", open + 1);
    if (open < 0 || close < 0) return [alternative];
    const options = alternative
      .slice(open + 1, close)
      .split(",")
      .map((option) => option.trim());
    const head = alternative.slice(0, open);
    const tail = alternative.slice(close + 1);
    return options.flatMap((_, i) =>
      subsets(options, i + 1).map((columns) => {
        const list = columns.join(", ");
        return `${head}${list}${tail.replaceAll("GROUP BY {}", `GROUP BY ${list}`)}`;
      }),
    );
  });
  return [...new Set(expanded)];
}

function columnComments(metadata: unknown, where: string): string[] {
  const tables = jsonField(metadata, "table_metadata", where);
  if (typeof tables !== "object" || tables === null)
    throw new Error(`${where}: bad table_metadata`);
  return Object.entries(tables).flatMap(([qualified, columns]: [string, unknown]) => {
    if (!Array.isArray(columns)) throw new Error(`${where}: ${qualified} is not a column list`);
    const dot = qualified.indexOf(".");
    const schema = dot < 0 ? "public" : qualified.slice(0, dot);
    const owner = `${quoteIdent(schema)}.${quoteIdent(qualified.slice(dot + 1).toLowerCase())}`;
    return columns.flatMap((column: unknown) => {
      const description = jsonString(column, "column_description", where).trim();
      if (description === "") return [];
      const name = quoteIdent(jsonString(column, "column_name", where).toLowerCase());
      return [`COMMENT ON COLUMN ${owner}.${name} IS ${quoteLiteral(description)};`];
    });
  });
}

async function databasePlan(context: IngestContext, database: string): Promise<DatabasePlan> {
  const dir = path.join(context.corpusDir, DEFOG_DATA_DIR, database);
  const cache = path.join(context.cacheDir, "defog");
  const schema = await gateScript(
    path.join(dir, `${database}.sql`),
    path.join(cache, `${database}.sql`),
  );
  const metadata: unknown = await Bun.file(path.join(dir, `${database}.json`)).json();
  const comments = await writeScript(
    path.join(cache, `${database}.comments.sql`),
    columnComments(metadata, `${database}.json`),
  );
  return { dbId: brandDbId(`defog_${database}`), scripts: [schema, comments] };
}

async function questionDrafts(context: IngestContext, stem: string): Promise<TaskDraft[]> {
  const relative = `data/${stem}_postgres.csv`;
  const file = path.join(context.corpusDir, SQL_EVAL_REPO, relative);
  const text = await Bun.file(file).text();
  const header = text.slice(0, text.indexOf("\n"));
  const columns = header.includes("instructions")
    ? (["db_name", "question", "query", "instructions"] as const)
    : (["db_name", "question", "query"] as const);
  return csvRows(text, columns, file).map((row, i) => {
    const instructions = columns.length === 4 ? row("instructions").trim() : "";
    return {
      id: brandTaskId(`defog:${stem}:${i}`),
      track: "functional",
      dbId: brandDbId(`defog_${row("db_name")}`),
      question: row("question"),
      evidence: instructions === "" ? null : instructions,
      goldSql: nonEmpty(expandDefogGold(row("query")), `${file} row ${i + 2}`),
      baselineSql: null,
      difficulty: null,
      efficiency: "never",
      requiredTag: null,
      referenceRows: null,
      source: { repo: SQL_EVAL_REPO, path: relative, id: String(i) },
    };
  });
}

export async function ingestDefog(context: IngestContext): Promise<TrackIngest> {
  const tasks = (
    await Promise.all(QUESTION_FILES.map((stem) => questionDrafts(context, stem)))
  ).flat();
  const databases = [...new Set(tasks.map((task) => task.dbId.slice("defog_".length)))].sort();
  return {
    databases: await Promise.all(databases.map((database) => databasePlan(context, database))),
    tasks,
    quarantined: [],
    notes: [],
  };
}
