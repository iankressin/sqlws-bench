import type * as T from "../types.ts";
import type { ProviderKeys } from "../types/gateway.ts";
import { PROVIDER_IDS } from "../types/members.ts";
import { ConfigError, keysOf } from "../config.ts";

const POSTGRES_URL = /^postgres(?:ql)?:\/\/\S+$/;

export interface HostEnv {
  readonly providerKeys: ProviderKeys;
  readonly db: T.DialectConnectionConfig | null;
}

// Env values are credentials, so these errors name the variable and never echo its value.
function envDbUrl(env: Readonly<Record<string, string | undefined>>, key: string): string | null {
  const value = env[key];
  if (value === undefined || value === "") return null;
  if (!POSTGRES_URL.test(value) || !URL.canParse(value)) {
    throw new ConfigError(`env: ${key}: expected a postgres:// URL (value withheld)`);
  }
  return value;
}

export function parseHostEnv(env: Readonly<Record<string, string | undefined>>): HostEnv {
  const keys: Partial<Record<T.ProviderId, string>> = {};
  for (const provider of keysOf(PROVIDER_IDS)) {
    const value = env[`${provider.toUpperCase()}_API_KEY`];
    if (value !== undefined && value !== "") keys[provider] = value;
  }
  const { anthropic: key, ...others } = keys;
  const providerKeys: ProviderKeys =
    key === undefined ? others : { ...others, anthropic: { kind: "api_key", key } };
  const adminUrl = envDbUrl(env, "BENCH_PG_ADMIN_URL");
  const readOnlyUrl = envDbUrl(env, "BENCH_PG_READONLY_URL");
  if ((adminUrl === null) !== (readOnlyUrl === null)) {
    const missing = adminUrl === null ? "BENCH_PG_ADMIN_URL" : "BENCH_PG_READONLY_URL";
    throw new ConfigError(`env: ${missing}: expected both database URLs or neither, got one`);
  }
  const db = adminUrl !== null && readOnlyUrl !== null ? { adminUrl, readOnlyUrl } : null;
  return { providerKeys, db };
}
