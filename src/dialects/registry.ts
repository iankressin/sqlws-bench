import type {
  DialectAdapter,
  DialectConnectionConfig,
  DialectFactory,
  DialectId,
} from "../types.ts";

export type DialectFactories = Readonly<Record<DialectId, DialectFactory | null>>;

const REGISTERED: DialectFactories = { postgres: null };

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
