import type { DialectConnectionConfig } from "../types/dialect.ts";
import type * as T from "../types.ts";
import type { ProviderKeys } from "../types/gateway.ts";
import type { AgentPreset } from "../types/harness.ts";
import { PROVIDER_IDS } from "../types/members.ts";
import { ConfigError, keysOf } from "../config.ts";

const POSTGRES_URL = /^postgres(?:ql)?:\/\/\S+$/;
const SUBSCRIPTION_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

export interface HostEnv {
  readonly providerKeys: ProviderKeys;
  readonly db: DialectConnectionConfig | null;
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

function anthropicCredential(key: string | undefined, token: string | undefined): ProviderKeys {
  if (key !== undefined && token !== undefined) {
    const both = `ANTHROPIC_API_KEY, ${SUBSCRIPTION_ENV}`;
    throw new ConfigError(
      `env: ${both}: expected one Anthropic credential, got both (values withheld)`,
    );
  }
  if (key !== undefined) return { anthropic: { kind: "api_key", key } };
  return token === undefined ? {} : { anthropic: { kind: "subscription", token } };
}

export function parseHostEnv(env: Readonly<Record<string, string | undefined>>): HostEnv {
  const keys: Partial<Record<T.ProviderId, string>> = {};
  for (const provider of keysOf(PROVIDER_IDS)) {
    const value = env[`${provider.toUpperCase()}_API_KEY`];
    if (value !== undefined && value !== "") keys[provider] = value;
  }
  const { anthropic: key, ...others } = keys;
  const token = env[SUBSCRIPTION_ENV] === "" ? undefined : env[SUBSCRIPTION_ENV];
  const providerKeys: ProviderKeys = { ...others, ...anthropicCredential(key, token) };
  const adminUrl = envDbUrl(env, "BENCH_PG_ADMIN_URL");
  const readOnlyUrl = envDbUrl(env, "BENCH_PG_READONLY_URL");
  if ((adminUrl === null) !== (readOnlyUrl === null)) {
    const missing = adminUrl === null ? "BENCH_PG_ADMIN_URL" : "BENCH_PG_READONLY_URL";
    throw new ConfigError(`env: ${missing}: expected both database URLs or neither, got one`);
  }
  const db = adminUrl !== null && readOnlyUrl !== null ? { adminUrl, readOnlyUrl } : null;
  return { providerKeys, db };
}

// Anthropic licenses a subscription token to Claude Code alone, so no other harness may spend it.
export function requireCredentials(presets: readonly AgentPreset[], keys: ProviderKeys): void {
  for (const { name, provider, harness } of presets) {
    if (keys[provider] === undefined) {
      throw new ConfigError(`env: ${provider.toUpperCase()}_API_KEY: agent ${name} needs this key`);
    }
    const claudeCode = harness.kind === "cli" && harness.id === "claude-code";
    if (provider === "anthropic" && keys.anthropic?.kind === "subscription" && !claudeCode) {
      const reason =
        "does not run Claude Code, the only harness a Claude subscription token may serve";
      throw new ConfigError(`env: ${SUBSCRIPTION_ENV}: agent ${name} ${reason}`);
    }
  }
}
