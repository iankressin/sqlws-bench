import type { SQL } from "bun";
import type { DbId, DialectFactory } from "../../types.ts";
import { executeReadOnly, introspectSchema, openPool, roleOf, withDatabase } from "./driver.ts";
import { parseAndValidateSelect } from "./parser.ts";
import { explainOnly, profileEfficiency } from "./profiler.ts";
import { evalOnSyntheticInstance } from "./synthetic.ts";

export { createPostgresAdmin } from "./admin.ts";

// Agent SQL already runs inside BEGIN READ ONLY; this covers any statement sent outside one.
const READ_ONLY_SESSION = { default_transaction_read_only: "on" };

export const createPostgresDialect: DialectFactory = (config) => {
  const pools = new Map<DbId, SQL>();
  const poolFor = (dbId: DbId): SQL => {
    const existing = pools.get(dbId);
    if (existing !== undefined) return existing;
    const pool = openPool(withDatabase(config.readOnlyUrl, dbId), READ_ONLY_SESSION);
    pools.set(dbId, pool);
    return pool;
  };
  const synthetic = { pool: openPool(config.adminUrl), readOnlyRole: roleOf(config.readOnlyUrl) };
  return Promise.resolve({
    dialect: "postgres",
    parseAndValidateSelect,
    introspectSchema: (dbId) => introspectSchema(poolFor(dbId), dbId),
    executeReadOnly: (dbId, sql, caps) => executeReadOnly(poolFor(dbId), sql, caps),
    explainOnly: (dbId, sql, timeoutMs) => explainOnly(poolFor(dbId), sql, timeoutMs),
    profileEfficiency: (dbId, sql, options) => profileEfficiency(poolFor(dbId), sql, options),
    evalOnSyntheticInstance: (instance, sqls, timeoutMs) =>
      evalOnSyntheticInstance(synthetic, instance, sqls, timeoutMs),
    close: async () => {
      await Promise.all([...pools.values(), synthetic.pool].map((pool) => pool.close()));
      pools.clear();
    },
  });
};
