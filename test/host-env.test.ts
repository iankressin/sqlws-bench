import { expect, test } from "bun:test";
import { ConfigError } from "../src/config.ts";
import { type HostEnv, parseHostEnv } from "../src/config/host-env.ts";
import type * as T from "../src/types.ts";
import type { ProviderKeys } from "../src/types/gateway.ts";

const CONN: T.DialectConnectionConfig = {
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
