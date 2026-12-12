import type { ColumnSchema, ForeignKey, TableSchema } from "../../types.ts";
import { field, isList } from "./parser.ts";
import { TABLE_RULES_SQL } from "./rules.ts";
import { kindForOid } from "./wire-values.ts";

const MAX_ENUM_VALUES = 20;
const MIN_ENUM_COVERAGE_FRACTION = 0.999;
export const CATALOG_PARAMS = [String(MAX_ENUM_VALUES), String(MIN_ENUM_COVERAGE_FRACTION)];

export const CATALOG_SQL = `
SELECT json_build_object(
  'keywords', (SELECT json_agg(word) FROM pg_get_keywords() WHERE catcode <> 'U'),
  'tables', coalesce((SELECT json_agg(json_build_object(
    'schema', n.nspname,
    'name', c.relname,
    'comment', obj_description(c.oid, 'pg_class'),
    'columns', coalesce((SELECT json_agg(json_build_object(
        'name', a.attname,
        'sqlType', format_type(a.atttypid, a.atttypmod),
        'typeOid', CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END,
        'notNull', a.attnotnull,
        'comment', col_description(c.oid, a.attnum),
        'enumValues', CASE
          WHEN t.typtype = 'e' THEN (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder)
            FROM pg_enum e WHERE e.enumtypid = t.oid HAVING count(*) <= $1)
          WHEN t.typcategory = 'S' THEN (SELECT json_agg(v ORDER BY v)
            FROM pg_stats s, unnest(s.most_common_vals::text::text[]) v
            WHERE s.schemaname = n.nspname AND s.tablename = c.relname AND s.attname = a.attname
              AND cardinality(s.most_common_vals::text::text[]) <= $1
              AND s.null_frac + (SELECT sum(f) FROM unnest(s.most_common_freqs) f) >= $2)
        END) ORDER BY a.attnum)
      FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]'),
    'primaryKey', coalesce((SELECT json_agg(a.attname ORDER BY k.ord)
      FROM pg_constraint p, unnest(p.conkey) WITH ORDINALITY k(num, ord), pg_attribute a
      WHERE p.conrelid = c.oid AND p.contype = 'p' AND a.attrelid = c.oid AND a.attnum = k.num), '[]'),
    'foreignKeys', coalesce((SELECT json_agg(json_build_object(
        'columns', (SELECT json_agg(a.attname ORDER BY k.ord)
          FROM unnest(f.conkey) WITH ORDINALITY k(num, ord)
          JOIN pg_attribute a ON a.attrelid = f.conrelid AND a.attnum = k.num),
        'refSchema', rn.nspname,
        'refTable', rc.relname,
        'refColumns', (SELECT json_agg(a.attname ORDER BY k.ord)
          FROM unnest(f.confkey) WITH ORDINALITY k(num, ord)
          JOIN pg_attribute a ON a.attrelid = f.confrelid AND a.attnum = k.num)
      ) ORDER BY f.conname)
      FROM pg_constraint f JOIN pg_class rc ON rc.oid = f.confrelid
      JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      WHERE f.conrelid = c.oid AND f.contype = 'f'), '[]'),
    'ruleSql', coalesce(${TABLE_RULES_SQL}, '[]')
  ) ORDER BY n.nspname, c.relname)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition
    AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
    AND has_table_privilege(c.oid, 'SELECT')), '[]'))`;

function expectValue<T>(value: unknown, guard: (raw: unknown) => raw is T, what: string): T {
  if (guard(value)) return value;
  throw new Error(`Catalog query returned ${JSON.stringify(value)} where ${what} was expected`);
}

const isString = (raw: unknown): raw is string => typeof raw === "string";
const asString = (raw: unknown): string => expectValue(raw, isString, "a string");
const asNullableString = (raw: unknown): string | null => (raw === null ? null : asString(raw));
const asList = (raw: unknown): readonly unknown[] => expectValue(raw, isList, "an array");
const asStrings = (raw: unknown): string[] => asList(raw).map(asString);

function decodeColumn(raw: unknown): ColumnSchema {
  const enumValues = field(raw, "enumValues");
  return {
    name: asString(field(raw, "name")),
    sqlType: asString(field(raw, "sqlType")),
    kind: kindForOid(Number(field(raw, "typeOid"))),
    notNull: field(raw, "notNull") === true,
    comment: asNullableString(field(raw, "comment")),
    enumValues: enumValues === null ? null : asStrings(enumValues),
  };
}

function decodeForeignKey(raw: unknown): ForeignKey {
  return {
    columns: asStrings(field(raw, "columns")),
    refSchema: asString(field(raw, "refSchema")),
    refTable: asString(field(raw, "refTable")),
    refColumns: asStrings(field(raw, "refColumns")),
  };
}

function decodeTable(raw: unknown): TableSchema {
  return {
    schema: asString(field(raw, "schema")),
    name: asString(field(raw, "name")),
    comment: asNullableString(field(raw, "comment")),
    columns: asList(field(raw, "columns")).map(decodeColumn),
    primaryKey: asStrings(field(raw, "primaryKey")),
    foreignKeys: asList(field(raw, "foreignKeys")).map(decodeForeignKey),
    ruleSql: asStrings(field(raw, "ruleSql")),
  };
}

const oneLine = (text: string): string => text.replaceAll(/\s+/g, " ").trim();

function columnNote(column: ColumnSchema): string | null {
  const notes = [
    column.comment === null ? null : oneLine(column.comment),
    column.enumValues === null ? null : `values: ${column.enumValues.join(", ")}`,
  ].filter((note) => note !== null);
  return notes.length === 0 ? null : notes.join("; ");
}

export function renderTable(table: TableSchema, ident: (name: string) => string): string {
  const names = (columns: readonly string[]): string => columns.map(ident).join(", ");
  const items = [
    ...table.columns.map((c) => ({
      text: `${ident(c.name)} ${c.sqlType}${c.notNull ? " NOT NULL" : ""}`,
      note: columnNote(c),
    })),
    ...(table.primaryKey.length === 0
      ? []
      : [{ text: `PRIMARY KEY (${names(table.primaryKey)})` }]),
    ...table.foreignKeys.map((fk) => ({
      text: `FOREIGN KEY (${names(fk.columns)}) REFERENCES ${ident(fk.refSchema)}.${ident(fk.refTable)} (${names(fk.refColumns)})`,
    })),
  ];
  const lines = items.map((item, i) => {
    const comma = i < items.length - 1 ? "," : "";
    const note = "note" in item && item.note !== null ? ` -- ${item.note}` : "";
    return `  ${item.text}${comma}${note}`;
  });
  const header = table.comment === null ? [] : [`-- ${oneLine(table.comment)}`];
  return [
    ...header,
    `CREATE TABLE ${ident(table.schema)}.${ident(table.name)} (`,
    ...lines,
    ");",
  ].join("\n");
}

export function decodeCatalog(raw: unknown): {
  readonly keywords: ReadonlySet<string>;
  readonly tables: readonly TableSchema[];
} {
  return {
    keywords: new Set(asStrings(field(raw, "keywords"))),
    tables: asList(field(raw, "tables")).map(decodeTable),
  };
}
