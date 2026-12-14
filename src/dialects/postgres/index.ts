import type { SQL } from "bun";
import {
  type DbError,
  type DbId,
  type DialectFactory,
  isDbId,
  type Result,
  type SyntheticInstance,
  type TableSchema,
} from "../../types.ts";
import { openCopies } from "./copy.ts";
import { executeReadOnly, introspectSchema, openPool, roleOf, withDatabase } from "./driver.ts";
import { parseAndValidateSelect } from "./parser.ts";
import { explainOnly, profileEfficiency } from "./profiler.ts";
import { evalOnSyntheticInstance } from "./synthetic.ts";

export { createPostgresAdmin } from "./admin.ts";

// Agent SQL already runs inside BEGIN READ ONLY; this covers any statement sent outside one.
const READ_ONLY_SESSION = { default_transaction_read_only: "on" };

// evalOnSyntheticInstance is given no database, so introspectSchema notes where each table came
// from. A table no adapter introspected runs in the copy of the read-only URL's own database.
const SOURCE = new WeakMap<TableSchema, DbId>();

function sourceOf(instance: SyntheticInstance, readOnlyUrl: string): Result<DbId, DbError> {
  const known = [...new Set(instance.flatMap(({ table }) => SOURCE.get(table) ?? []))];
  const home = decodeURIComponent(new URL(readOnlyUrl).pathname.slice(1));
  const [source = home, ...others] = known;
  const refuse = (message: string): Result<DbId, DbError> => {
    return { ok: false, error: { kind: "rejected", message } };
  };
  if (others.length > 0) return refuse(`The instance mixes tables of ${known.join(" and ")}.`);
  return isDbId(source) ? { ok: true, value: source } : refuse(`${home} is no database id.`);
}

export const createPostgresDialect: DialectFactory = (config) => {
  const pools = new Map<DbId, SQL>();
  const poolFor = (dbId: DbId): SQL => {
    const existing = pools.get(dbId);
    if (existing !== undefined) return existing;
    const pool = openPool(withDatabase(config.readOnlyUrl, dbId), READ_ONLY_SESSION);
    pools.set(dbId, pool);
    return pool;
  };
  const copies = openCopies({ ...config, readOnlyRole: roleOf(config.readOnlyUrl) });
  return Promise.resolve({
    dialect: "postgres",
    parseAndValidateSelect,
    introspectSchema: async (dbId) => {
      const catalog = await introspectSchema(poolFor(dbId), dbId);
      for (const table of catalog.tables) SOURCE.set(table, dbId);
      return catalog;
    },
    executeReadOnly: (dbId, sql, caps) => executeReadOnly(poolFor(dbId), sql, caps),
    explainOnly: (dbId, sql, timeoutMs) => explainOnly(poolFor(dbId), sql, timeoutMs),
    profileEfficiency: (dbId, sql, options) => profileEfficiency(poolFor(dbId), sql, options),
    evalOnSyntheticInstance: async (instance, sqls, timeoutMs) => {
      const source = sourceOf(instance, config.readOnlyUrl);
      if (!source.ok) return source;
      const ran = await copies.use(source.value, (session) =>
        evalOnSyntheticInstance(session, instance, sqls, timeoutMs),
      );
      return ran.ok ? ran.value : ran;
    },
    close: async () => {
      await copies.close();
      await Promise.all([...pools.values()].map((pool) => pool.close()));
      pools.clear();
    },
  });
};
