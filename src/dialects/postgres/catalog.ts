import type { ColumnSchema, ForeignKey, TableSchema } from "../../types.ts";
import { field, isList } from "./parser.ts";
import { TABLE_RULES_SQL } from "./rules.ts";
import { kindForOid } from "./wire-values.ts";

const MAX_ENUM_VALUES = 20;
// The ANALYZE sample only rules out columns with far more values than a list holds. Columns that
// pass get an exact DISTINCT, so the lists do not depend on which rows the sample drew.
const MAX_ESTIMATED_DISTINCT = 10 * MAX_ENUM_VALUES;
export const CATALOG_PARAMS = [String(MAX_ENUM_VALUES), String(MAX_ESTIMATED_DISTINCT)];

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
        END,
        'valuesSql', CASE WHEN t.typtype <> 'e' AND t.typcategory = 'S' AND coalesce((SELECT
            CASE WHEN s.n_distinct < 0 THEN -s.n_distinct * c.reltuples ELSE s.n_distinct END
            FROM pg_stats s WHERE s.schemaname = n.nspname AND s.tablename = c.relname
              AND s.attname = a.attname AND NOT s.inherited), 0) <= $2
          THEN format('SELECT ARRAY(SELECT DISTINCT %1$I::text COLLATE "C" FROM %2$I.%3$I
            WHERE %1$I IS NOT NULL ORDER BY 1 LIMIT %4$s)', a.attname, n.nspname, c.relname, $1::int + 1)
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

// sql reads the exact value list of one text column, which belongs at tables[table].columns[column].
export interface ValueListQuery {
  readonly table: number;
  readonly column: number;
  readonly sql: string;
}

function valueListQueries(rawTables: readonly unknown[]): ValueListQuery[] {
  return rawTables.flatMap((rawTable, table) =>
    asList(field(rawTable, "columns")).flatMap((rawColumn, column) => {
      const sql = field(rawColumn, "valuesSql");
      return sql === null ? [] : [{ table, column, sql: asString(sql) }];
    }),
  );
}

export function decodeCatalog(raw: unknown): {
  readonly keywords: ReadonlySet<string>;
  readonly tables: readonly TableSchema[];
  readonly valueLists: readonly ValueListQuery[];
} {
  const rawTables = asList(field(raw, "tables"));
  return {
    keywords: new Set(asStrings(field(raw, "keywords"))),
    tables: rawTables.map(decodeTable),
    valueLists: valueListQueries(rawTables),
  };
}

// lists[i] is what valueLists[i] returned: up to MAX_ENUM_VALUES + 1 values, so more means none.
export function withValueLists(
  tables: readonly TableSchema[],
  valueLists: readonly ValueListQuery[],
  lists: readonly unknown[],
): TableSchema[] {
  const listed = new Map(
    valueLists.map((query, i) => [`${query.table}.${query.column}`, lists[i]]),
  );
  return tables.map((table, t) => ({
    ...table,
    columns: table.columns.map((column, c) => {
      const values = asList(listed.get(`${t}.${c}`) ?? []).map(asString);
      const fits = values.length > 0 && values.length <= MAX_ENUM_VALUES;
      return fits ? { ...column, enumValues: values } : column;
    }),
  }));
}
