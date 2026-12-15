import type { SQL } from "bun";
import type { DbId } from "../../types/ids.ts";
import type { DialectFactory } from "../../types/dialect.ts";
import { openCopies } from "./copy.ts";
import { executeReadOnly, introspectSchema, roleOf, withDatabase } from "./driver.ts";
import { parseAndValidateSelect } from "./parser.ts";
import { explainOnly, profileEfficiency } from "./profiler.ts";
import { openSessions } from "./sessions.ts";
import { evalOnSyntheticInstance } from "./synthetic.ts";

export { createPostgresAdmin } from "./admin.ts";

// Agent SQL already runs inside BEGIN READ ONLY; this covers any statement sent outside one.
const READ_ONLY_SESSION = { default_transaction_read_only: "on" };

export const createPostgresDialect: DialectFactory = (config) => {
  const reads = openSessions(READ_ONLY_SESSION);
  const read = <T>(dbId: DbId, work: (client: SQL) => Promise<T>): Promise<T> =>
    reads.use(withDatabase(config.readOnlyUrl, dbId), work);
  const copies = openCopies({ ...config, readOnlyRole: roleOf(config.readOnlyUrl) });
  return Promise.resolve({
    dialect: "postgres",
    parseAndValidateSelect,
    introspectSchema: (dbId) => read(dbId, (client) => introspectSchema(client, dbId)),
    executeReadOnly: (dbId, sql, caps) => read(dbId, (c) => executeReadOnly(c, sql, caps)),
    explainOnly: (dbId, sql, timeoutMs) => read(dbId, (c) => explainOnly(c, sql, timeoutMs)),
    profileEfficiency: (dbId, sql, options) =>
      read(dbId, (c) => profileEfficiency(c, sql, options)),
    evalOnSyntheticInstance: async (dbId, instance, sqls, timeoutMs) => {
      const ran = await copies.use(dbId, (session) =>
        evalOnSyntheticInstance(session, instance, sqls, timeoutMs),
      );
      return ran.ok ? ran.value : ran;
    },
    close: async () => {
      await copies.close();
      await reads.close();
    },
  });
};
