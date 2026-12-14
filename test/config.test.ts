import { describe, expect, test } from "bun:test";
import path from "node:path";
import * as config from "../src/config.ts";
import type * as T from "../src/types.ts";
import type { ProviderKeys } from "../src/types/gateway.ts";
import type {
  AugmentationProfile,
  CliHarnessId,
  HarnessId,
  McpServerSpec,
} from "../src/types/harness.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const ROOTS = { baseDir: "/bench", homeDir: "/h" };
const read = (file: string): Promise<string> => Bun.file(path.join(ROOT, file)).text();

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof config.ConfigError ? error.message : Bun.inspect(error);
  }
  return "did not throw";
}

const tokens = (parts: Partial<T.ModelTokenUsage>): T.ModelTokenUsage => {
  const none = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const zero = { ...none, cacheWrite1hTokens: 0, reasoningTokens: 0, outputTokens: 0 };
  return { ...zero, requestCount: 1, ...parts };
};
const priced = (usd: number): T.TrialCost => ({ kind: "priced", usd });
const CONN: T.DialectConnectionConfig = {
  adminUrl: "postgres://h/a",
  readOnlyUrl: "postgres://h/r",
};
const AGENT_TOML =
  'trial_timeout_ms = 1000\nquery_budget = 25\n[agents.a]\nkind = "cli"\nharness = "codex"\nprovider = "openai"\nmodel = "m"\n';
const PRICE_TOML =
  '[models.m]\ninput = 1\ncache_read = 2\ncache_write = 4\ncache_write_1h = 32\nreasoning = 8\noutput = 16\nas_of = "2026-12-11"\nsource = "https://x.test"\n';
const RAW_TOML = '[profiles.raw]\ndescription = "baseline"\n';
const PRICES: config.PricingTable = config.parsePricingToml(PRICE_TOML);
const BASES = { pricing: PRICE_TOML, agents: AGENT_TOML, profiles: RAW_TOML };
const PARSERS = {
  pricing: config.parsePricingToml,
  agents: config.parseAgentsToml,
  profiles: (text: string) => config.parseProfilesToml(text, ROOTS),
};

describe("config", () => {
  const uncomment = (text: string, marker: string): string => {
    const at = text.indexOf(marker);
    return text.slice(0, at) + text.slice(at).replaceAll(/^# ?/gm, "");
  };

  test("agents.toml covers the 7 CLIs, the api-agent presets, and prices every model", async () => {
    const parsed: config.AgentsConfig = config.parseAgentsToml(await read("agents.toml"));
    const pricing = config.parsePricingToml(await read("pricing.toml"));
    const clis = parsed.agents.flatMap((a): CliHarnessId[] => {
      return a.harness.kind === "cli" ? [a.harness.id] : [];
    });
    const loops = parsed.agents.flatMap((a) => {
      return a.harness.kind === "api-agent" ? [`${a.name}:${a.harness.maxTurns}`] : [];
    });
    const models = ["claude", "gemini", "gpt", "grok", "kimi-k3"];
    const expected = models.flatMap((model) => [`${model}-oneshot:1`, `${model}:30`]);
    const callable = parsed.agents.flatMap((a) => a.allowedModels);
    expect([...new Set(clis)].toSorted().join(" ")).toBe(
      "agy claude-code codex gemini-cli grok-cli hermes pi",
    );
    expect(loops.toSorted()).toEqual(expected.toSorted());
    expect(callable.filter((model) => !pricing.has(model))).toEqual([]);
    expect([parsed.trialTimeoutMs, parsed.queryBudget]).toEqual([900_000, 25]);
  });

  test("the commented templates parse once uncommented", async () => {
    const agents = uncomment(await read("agents.toml"), "# [agents.my-cli]");
    const custom = config.parseAgentsToml(agents).agents.find((agent) => agent.name === "my-cli");
    expect(custom?.harness).toMatchObject({ kind: "cmd", binary: "my-cli" });
    const text = uncomment(await read("profiles.toml"), "# [profiles.sqlws-verified]");
    const [raw, extra]: readonly AugmentationProfile[] = config.parseProfilesToml(text, ROOTS);
    const lint: McpServerSpec | undefined = extra?.mcpServers["local_lint"];
    const pluginKeys: HarnessId[] = ["pi", "claude-code"];
    expect(raw).toMatchObject({ name: "raw", skills: [], mcpServers: {}, instructionsFile: null });
    expect(extra?.skills).toEqual(["/skills/pg-query-tuning", "/h/.pi/agent/skills/sqlws-schema"]);
    expect(extra?.instructionsFile).toBe("/bench/augmentations/sql-guidelines.md");
    expect(lint).toMatchObject({ transport: "stdio", command: "sql-lint-mcp", args: ["--stdio"] });
    expect(Object.keys(extra?.plugins ?? {})).toEqual(pluginKeys);
  });

  test.each([
    ["pricing", "cache_read = 2\n=>", "models.m.cache_read", "nothing"],
    ["pricing", "output = 16=>output = -1", "models.m.output", "-1"],
    ["pricing", 'as_of = "2026-12-11"\n=>', "models.m.as_of", "nothing"],
    ["pricing", "=>batch = 1\n", "models.m.batch", "1"],
    ["agents", '"cli"=>"clii"', "agents.a.kind", '"clii"'],
    ["agents", "1000=>-5", "trial_timeout_ms", "-5"],
    ["agents", '"openai"=>"openia"', "agents.a.provider", '"openia"'],
    ["agents", '=>allowed_models = ["x"]\n', "agents.a.allowed_models", '["x"]'],
    ["agents", '=>allowed_model = ["m"]\n', "agents.a.allowed_model", '["m"]'],
    ["profiles", '=>skills = ["s"]\n', "profiles.raw.skills", '["s"]'],
    ["profiles", "raw=>other", "profiles", '{"other":{"description":"baseline"}}'],
    ["profiles", '=>[profiles.p]\nplugins.vim = ["x"]\n', "profiles.p.plugins.vim", '["x"]'],
  ] as const)("%s.toml edited by %p names %s and the value", (file, edit, key, got) => {
    const [find = "", change = ""] = edit.split("=>");
    const text = find === "" ? BASES[file] + change : BASES[file].replace(find, change);
    const message = messageOf(() => PARSERS[file](text));
    expect(message).toStartWith(`${file}.toml: ${key}: `);
    expect(message).toEndWith(`, got ${got}`);
  });

  test("computeCostUsd prices each token bucket at its own rate", () => {
    const cost = (usage: T.UsageByModel): T.TrialCost => config.computeCostUsd(usage, PRICES);
    const million = 1_000_000;
    expect(cost({ m: tokens({ uncachedInputTokens: million }) })).toEqual(priced(1));
    expect(cost({ m: tokens({ cacheReadTokens: million }) })).toEqual(priced(2));
    expect(cost({ m: tokens({ cacheWriteTokens: million }) })).toEqual(priced(4));
    expect(cost({ m: tokens({ cacheWrite1hTokens: million }) })).toEqual(priced(32));
    expect(cost({ m: tokens({ reasoningTokens: million }) })).toEqual(priced(8));
    expect(cost({ m: tokens({ outputTokens: million }) })).toEqual(priced(16));
    const dated = { "m-20251001": tokens({ outputTokens: million }), "m-2026-01-31": tokens({}) };
    expect(cost(dated)).toEqual(priced(16));
    const strangers = { "m-mini": tokens({}), m: tokens({}), "a-new": tokens({}) };
    expect(cost(strangers)).toEqual({ kind: "unpriced", models: ["a-new", "m-mini"] });
  });

  test("computeCostUsd gives the same total whatever order the models were metered in", () => {
    const row = (model: string, rate: string): string => {
      return PRICE_TOML.replace("s.m", `s.${model}`).replace("input = 1", `input = ${rate}`);
    };
    const pricing = config.parsePricingToml(row("a", "0.1") + row("b", "0.2") + row("c", "0.3"));
    const one = tokens({ uncachedInputTokens: 1 });
    const forward = config.computeCostUsd({ a: one, b: one, c: one }, pricing);
    const backward = config.computeCostUsd({ c: one, b: one, a: one }, pricing);
    expect(forward).toEqual(priced((0.1 + 0.2 + 0.3) / 1_000_000));
    expect(backward).toEqual(forward);
  });

  test("parseHostEnv keeps provider keys, pairs the database URLs, and withholds values", () => {
    const urls = { BENCH_PG_ADMIN_URL: CONN.adminUrl, BENCH_PG_READONLY_URL: CONN.readOnlyUrl };
    const env: config.HostEnv = config.parseHostEnv({
      XAI_API_KEY: "k",
      OPENAI_API_KEY: "",
      ...urls,
    });
    const keys: ProviderKeys = { xai: "k" };
    expect(env).toEqual({ providerKeys: keys, db: CONN });
    expect(config.parseHostEnv({})).toEqual({ providerKeys: {}, db: null });
    const lone = messageOf(() => config.parseHostEnv({ BENCH_PG_ADMIN_URL: CONN.adminUrl }));
    expect(lone).toStartWith("env: BENCH_PG_READONLY_URL: ");
    const leak = messageOf(() => config.parseHostEnv({ ...urls, BENCH_PG_ADMIN_URL: "hunter2" }));
    expect(leak).toBe("env: BENCH_PG_ADMIN_URL: expected a postgres:// URL (value withheld)");
  });

  const commands: readonly (readonly [string, object])[] = [
    ["--help", { kind: "help" }],
    ["prepare --tracks 4,2", { corpusDir: "../corpus", tracks: ["optimize", "dirty_schema"] }],
    ["setup-sandboxes", { kind: "setup-sandboxes", agents: null }],
    ["verify-scorer --corpus-dir /c", { kind: "verify-scorer", corpusDir: "/c" }],
    ["grade --run r1 --compare-runs r2,r3", { runDir: "r1", compareRunDirs: ["r2", "r3"] }],
    ["report --run r1", { kind: "report", runDir: "r1" }],
  ];
  test.each(commands)("parseCliArgs reads %p", (argv, expected) => {
    const command: config.CliCommand = config.parseCliArgs(argv.split(" "));
    expect(command).toMatchObject(expected);
  });

  test("parseCliArgs fills run defaults and names the flag and value it rejects", () => {
    const defaults = {
      profile: "smoke",
      augmentation: "raw",
      accessMode: "live-db",
      concurrency: 4,
    };
    const rest = {
      kind: "run",
      agents: ["codex", "pi"],
      resumeDir: null,
      allowUnproxiedOauth: false,
    };
    expect(config.parseCliArgs(["run", "--agents", "codex, pi"])).toMatchObject({
      ...defaults,
      ...rest,
    });
    const full = "run --agents pi --profile core --mode schema-only --concurrency 8 --resume r1";
    const flags = { profile: "core", accessMode: "schema-only", concurrency: 8, resumeDir: "r1" };
    const parsed = config.parseCliArgs(`${full} --allow-unproxied-oauth`.split(" "));
    expect(parsed).toMatchObject({ ...flags, allowUnproxiedOauth: true });
    const reject = (argv: string): string => messageOf(() => config.parseCliArgs(argv.split(" ")));
    expect(reject("run --agents pi --profile big")).toEndWith('smoke|core|full, got "big"');
    expect(reject("run --agents pi --concurrency 0")).toEndWith('from 1 to 32, got "0"');
    expect(reject("run")).toStartWith("argv: --agents: ");
    expect(reject("prepare --tracks 5")).toStartWith("argv: --tracks: ");
    expect(reject("report --run r1 --agents pi")).toBe('argv: --agents: unexpected key, got "pi"');
    expect(reject("frobnicate")).toStartWith("argv: command: expected one of prepare|");
    expect(reject("report --nope")).toBe("argv: Unknown option '--nope'");
  });
});
