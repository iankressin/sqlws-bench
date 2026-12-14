import type {
  DatabaseAdmin,
  DialectAdapter,
  DialectConnectionConfig,
  DialectFactory,
  DialectId,
} from "../types/dialect.ts";
import { createPostgresAdmin, createPostgresDialect } from "./postgres/index.ts";

export type DialectFactories = Readonly<Record<DialectId, DialectFactory | null>>;
type AdminFactory = (config: DialectConnectionConfig) => DatabaseAdmin;

const REGISTERED: DialectFactories = { postgres: createPostgresDialect };
const ADMINS: Readonly<Record<DialectId, AdminFactory>> = { postgres: createPostgresAdmin };

export async function createDialect(
  id: DialectId,
  config: DialectConnectionConfig,
  factories: DialectFactories = REGISTERED,
): Promise<DialectAdapter> {
  const factory = factories[id];
  if (factory === null) {
    throw new Error(`Dialect "${id}" has no adapter registered in src/dialects/registry.ts`);
  }
  return factory(config);
}

export function createDatabaseAdmin(id: DialectId, config: DialectConnectionConfig): DatabaseAdmin {
  return ADMINS[id](config);
}
