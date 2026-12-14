import { expect, test } from "bun:test";
import { ConfigError } from "../src/config.ts";
import { type HostEnv, parseHostEnv } from "../src/config/host-env.ts";
import type { DialectConnectionConfig } from "../src/types/dialect.ts";
import type { ProviderKeys } from "../src/types/gateway.ts";

const CONN: DialectConnectionConfig = {
  adminUrl: "postgres://h/a",
  readOnlyUrl: "postgres://h/r",
};

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof ConfigError ? error.message : Bun.inspect(error);
  }
  return "did not throw";
}

test("parseHostEnv keeps provider keys, pairs the database URLs, and withholds values", () => {
  const urls = { BENCH_PG_ADMIN_URL: CONN.adminUrl, BENCH_PG_READONLY_URL: CONN.readOnlyUrl };
  const env: HostEnv = parseHostEnv({
    XAI_API_KEY: "k",
    OPENAI_API_KEY: "",
    ...urls,
  });
  const keys: ProviderKeys = { xai: "k" };
  expect(env).toEqual({ providerKeys: keys, db: CONN });
  expect(parseHostEnv({})).toEqual({ providerKeys: {}, db: null });
  const lone = messageOf(() => parseHostEnv({ BENCH_PG_ADMIN_URL: CONN.adminUrl }));
  expect(lone).toStartWith("env: BENCH_PG_READONLY_URL: ");
  const leak = messageOf(() => parseHostEnv({ ...urls, BENCH_PG_ADMIN_URL: "hunter2" }));
  expect(leak).toBe("env: BENCH_PG_ADMIN_URL: expected a postgres:// URL (value withheld)");
});

test("parseHostEnv takes one Anthropic credential and refuses both without echoing either", () => {
  const key = { ANTHROPIC_API_KEY: "sk-ant-api-secret" };
  const token = { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-secret" };
  const anthropic = (env: Readonly<Record<string, string>>) => parseHostEnv(env).providerKeys;
  expect([
    anthropic(key),
    anthropic(token),
    anthropic({ ...key, CLAUDE_CODE_OAUTH_TOKEN: "" }),
  ]).toEqual([
    { anthropic: { kind: "api_key", key: "sk-ant-api-secret" } },
    { anthropic: { kind: "subscription", token: "sk-ant-oat-secret" } },
    { anthropic: { kind: "api_key", key: "sk-ant-api-secret" } },
  ]);
  expect(messageOf(() => parseHostEnv({ ...key, ...token }))).toBe(
    "env: ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN: expected one Anthropic credential, got both (values withheld)",
  );
});
