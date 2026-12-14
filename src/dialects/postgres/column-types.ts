import type { SQL } from "bun";
import type { Result } from "../../types/result.ts";
import type { ColumnSchema, SyntheticInstance, SyntheticTable } from "../../types/schema.ts";
import { isJsonList } from "../../types/json.ts";
import { type DbResult, toDbError } from "./driver.ts";
import type { PgType, PgTypes } from "./samples.ts";

const CANONICAL_TYPE_SQL = "SELECT format_type(to_regtype($1), to_regtypemod($1))";
// One type by its oid and modifier: its shape, and the type it is built from. A domain over an
// array counts as a domain.
const shapeOf = (oid: string, typmod: string): string => `SELECT t.oid, ${typmod},
  CASE WHEN t.typtype = 'd' THEN 'domain' WHEN t.typcategory = 'A' THEN 'array'
    WHEN t.typtype = 'e' THEN 'enum' WHEN t.typtype = 'r' THEN 'range'
    WHEN t.typtype = 'm' THEN 'multirange' ELSE 'base' END,
  CASE WHEN t.typtype = 'd' THEN t.typbasetype WHEN t.typcategory = 'A' THEN t.typelem
    WHEN t.typtype = 'r' THEN r.rngsubtype WHEN t.typtype = 'm' THEN r.rngtypid END,
  CASE WHEN t.typtype = 'd' THEN t.typtypmod WHEN t.typcategory = 'A' THEN ${typmod} ELSE -1 END
  FROM pg_type t LEFT JOIN pg_range r ON t.oid IN (r.rngtypid, r.rngmultitypid) WHERE t.oid = ${oid}`;
// Each named type and every type it is built from: the element of an array, the base of a domain,
// the subtype of a range and the range of a multirange.
const PARTS_SQL = `WITH RECURSIVE part (oid, typmod, shape, of_oid, of_typmod) AS (
  SELECT s.* FROM json_array_elements_text($1::json) AS name,
    LATERAL (${shapeOf("to_regtype(name)", "to_regtypemod(name)")}) AS s
  UNION
  SELECT s.* FROM part p, LATERAL (${shapeOf("p.of_oid", "p.of_typmod")}) AS s)
SELECT json_agg(json_build_array(format_type(p.oid, p.typmod), p.shape, CASE WHEN p.shape = 'enum'
    THEN (SELECT json_agg(l.enumlabel ORDER BY l.enumsortorder) FROM pg_enum l WHERE l.enumtypid = p.oid)
    ELSE to_json(format_type(p.of_oid, p.of_typmod)) END)) FROM part p`;

// to_regtype returns NULL for an unknown type and raises an error for text that is no type name.
async function canonicalType(conn: SQL, sqlType: string): Promise<Result<string, string>> {
  try {
    const rows = await conn.unsafe<unknown[][]>(CANONICAL_TYPE_SQL, [sqlType]).values();
    const name = rows[0]?.[0];
    return typeof name === "string"
      ? { ok: true, value: name }
      : { ok: false, error: "no such type" };
  } catch (error) {
    return { ok: false, error: toDbError(error).message };
  }
}

// DDL and casts paste the type text, so only the server's spelling of a type it knows reaches them.
async function withCanonicalTypes(
  conn: SQL,
  instance: SyntheticInstance,
): DbResult<SyntheticInstance> {
  const canonical = new Map<string, Result<string, string>>();
  const tables: SyntheticTable[] = [];
  for (const { table, rows } of instance) {
    const columns: ColumnSchema[] = [];
    for (const column of table.columns) {
      const resolved = canonical.get(column.sqlType) ?? (await canonicalType(conn, column.sqlType));
      if (!resolved.ok) {
        const type = JSON.stringify(column.sqlType);
        const message = `Column ${table.name}.${column.name} has unsupported type ${type}: ${resolved.error}.`;
        return { ok: false, error: { kind: "rejected", message } };
      }
      canonical.set(column.sqlType, resolved);
      columns.push({ ...column, sqlType: resolved.value });
    }
    tables.push({ table: { ...table, columns }, rows });
  }
  return { ok: true, value: tables };
}

const isStrings = (raw: unknown): raw is readonly string[] =>
  isJsonList(raw) && raw.every((item) => typeof item === "string");

function decodeType(shape: unknown, detail: unknown): PgType {
  if (shape === "base") return { shape };
  if (shape === "enum" && isStrings(detail)) return { shape, labels: detail };
  const built = shape === "array" || shape === "domain" || shape === "range";
  if ((built || shape === "multirange") && typeof detail === "string") return { shape, of: detail };
  throw new Error(`The type query returned ${JSON.stringify([shape, detail])}`);
}

export interface ResolvedTypes {
  readonly instance: SyntheticInstance;
  readonly types: PgTypes;
}

export async function resolveColumnTypes(
  conn: SQL,
  instance: SyntheticInstance,
): DbResult<ResolvedTypes> {
  const canonical = await withCanonicalTypes(conn, instance);
  if (!canonical.ok) return canonical;
  const columns = canonical.value.flatMap(({ table }) => table.columns);
  const names = [...new Set(columns.map((column) => column.sqlType))];
  const found = await conn.unsafe<unknown[][]>(PARTS_SQL, [JSON.stringify(names)]).values();
  const parts: unknown = found[0]?.[0] ?? [];
  if (!isJsonList(parts)) throw new Error(`The type query returned ${JSON.stringify(parts)}`);
  const types = new Map<string, PgType>();
  for (const part of parts) {
    const [name, shape, detail] = isJsonList(part) ? part : [];
    if (typeof name === "string") types.set(name, decodeType(shape, detail));
  }
  return { ok: true, value: { instance: canonical.value, types } };
}
