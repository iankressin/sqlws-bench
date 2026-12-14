import { jsonField, jsonString, quoteIdent } from "../src/corpus/manifest.ts";

export const BIRD_SCHEMA =
  "IBM/text2sql-eval-toolkit/data/benchmarks/bird_mini_dev_postgres-schema.json";

interface BirdColumn {
  readonly name: string;
  readonly type: string;
  readonly key: boolean;
  readonly references: readonly (readonly [table: string, column: string])[];
}

function list(raw: unknown, where: string): readonly unknown[] {
  if (!Array.isArray(raw)) throw new Error(`${where}: expected a list`);
  return raw;
}

function birdColumn(raw: unknown, where: string): BirdColumn {
  const [name, type] = [jsonString(raw, "name", where), jsonString(raw, "type", where)];
  if (!/^[A-Z ]+$/.test(type)) throw new Error(`${where}: unexpected column type ${type}`);
  const references = list(jsonField(raw, "foreign_keys", where), where).map(
    (ref) =>
      [jsonString(ref, "target_table", where), jsonString(ref, "target_column", where)] as const,
  );
  return { name, type, key: jsonField(raw, "primary_key", where) === true, references };
}

// PostgreSQL needs a unique target, so a reference is declared only to a whole one-column key.
export function birdDdl(schema: unknown, database: string): string {
  const where = `${BIRD_SCHEMA} ${database}`;
  const specs = jsonField(jsonField(schema, database, where), "tables", where);
  if (typeof specs !== "object" || specs === null) throw new Error(`${where}: no table map`);
  const tables = Object.entries(specs).map(([name, spec]: [string, unknown]) => {
    const columns = list(jsonField(spec, "columns", where), where);
    return { name, columns: columns.map((raw) => birdColumn(raw, where)) };
  });
  const keys = new Map(
    tables.map((t) => [t.name, t.columns.filter((c) => c.key).map((c) => c.name)]),
  );
  const creates = tables.map(({ name, columns }) => {
    const key = (keys.get(name) ?? []).map(quoteIdent);
    const parts = columns.map((c) => `${quoteIdent(c.name)} ${c.type}`);
    if (key.length > 0) parts.push(`PRIMARY KEY (${key.join(", ")})`);
    return `CREATE TABLE ${quoteIdent(name)} (${parts.join(", ")});`;
  });
  const references = tables.flatMap(({ name, columns }) =>
    columns.flatMap((column) =>
      column.references
        .filter(([target, targetColumn]) => keys.get(target)?.join() === targetColumn)
        .map(([target, targetColumn]) => {
          const [from, to] = [quoteIdent(column.name), quoteIdent(targetColumn)];
          return `ALTER TABLE ${quoteIdent(name)} ADD FOREIGN KEY (${from}) REFERENCES ${quoteIdent(target)} (${to});`;
        }),
    ),
  );
  return [...creates, ...references].join("\n");
}
