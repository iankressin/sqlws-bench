import type { SQL } from "bun";
import type { ColumnSchema, Result, SyntheticInstance, SyntheticTable } from "../../types.ts";
import { type DbResult, toDbError } from "./driver.ts";

const CANONICAL_TYPE_SQL = "SELECT format_type(to_regtype($1), to_regtypemod($1))";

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
export async function withCanonicalTypes(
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
