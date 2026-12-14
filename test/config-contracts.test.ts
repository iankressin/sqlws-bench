import { describe, expect, expectTypeOf, test } from "bun:test";
import path from "node:path";
import * as config from "../src/config.ts";
import { createDialect, type DialectFactories } from "../src/dialects/registry.ts";
import type * as T from "../src/types.ts";
import { isDbId, isRunId, isTaskId, isTrialToken } from "../src/types.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const ROOTS = { baseDir: "/bench", homeDir: "/h" };
const read = (file: string): Promise<string> => Bun.file(path.join(ROOT, file)).text();
const ok = <V>(value: V): T.Result<V, never> => ({ ok: true, value });
const err = <E>(error: E): T.Result<never, E> => ({ ok: false, error });

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof config.ConfigError ? error.message : Bun.inspect(error);
  }
  return "did not throw";
}

const DB: T.DbId = brand(isDbId, "defog_academic");
const TASK: T.TaskId = brand(isTaskId, "defog:academic:12");
const RUN: T.RunId = brand(isRunId, "2026-12-11T10-00-00Z-smoke-raw");
const TOKEN: T.TrialToken = brand(isTrialToken, `trial_${"0f".repeat(16)}`);
const KEY: T.TrialKey = { runId: RUN, taskId: TASK, agent: "claude", augmentation: "raw" };
const DIALECT: T.DialectId = "postgres";
const TRACK: T.TrackId = "functional";
const MODE: T.AccessMode = "live-db";
const HARD: T.Difficulty = "hard";
const TAG: T.SqlFeatureTag = "joins>=3";
const SMOKE: T.ExecutionProfile = "smoke";
const WIRE: T.StatsProvenance = "wire_verified";
const PROVIDER: T.ProviderId = "anthropic";
const SQL: T.GateSqlRequest = { sql: "SELECT aid FROM author" };

const NULL: T.CanonicalValue = { kind: "null" };
const BIG: T.CanonicalRow = [{ kind: "int", value: "9007199254740993" }];
const IDS: T.CanonicalTable = { columns: [{ name: "aid", kind: "int" }], rows: [BIG, [NULL]] };
const NO_COLUMNS: readonly T.ColumnSchema[] = [];
const NO_KEYS: readonly T.ForeignKey[] = [];
const AUTHOR: T.TableSchema = {
  schema: "public",
  name: "author",
  comment: "One row per author.",
  columns: NO_COLUMNS,
  primaryKey: ["aid"],
  foreignKeys: NO_KEYS,
  ruleSql: [],
};
const CATALOG: T.SchemaCatalog = { dbId: DB, ddl: "CREATE TABLE author ();", tables: [AUTHOR] };
const SEED: T.SyntheticTable = { table: AUTHOR, rows: [BIG] };
const INSTANCE: T.SyntheticInstance = [SEED];
const ORDER: T.OrderByKey = { outputIndex: 0, descending: true, nullsFirst: false };
const LITERAL: T.SqlLiteral = { kind: "integer", text: "3", context: "predicate", column: "aid" };
const AST: T.SqlAstInfo = {
  tables: ["author"],
  orderByKeys: [ORDER],
  hasLimit: false,
  literals: [LITERAL],
  features: [TAG],
  environmentReads: [],
};
const REJECTED: T.SqlRejection = { reason: "writes_or_locks", message: "FOR UPDATE takes locks" };
const TIMEOUT: T.DbError = { kind: "timeout", message: "canceled after 30000 ms" };
const ROWS: T.QueryResult = { table: IDS, truncated: false, execMs: 2 };
const PLAN: T.ExplainResult = { planSummary: "Seq Scan on author", execMs: 1 };
const SORT: T.PlanWarning = "external_sort";
const WORK: T.WorkMetrics = {
  logicalWork: 12,
  workUnit: "pages_8kb",
  execMs: 1.5,
  diskSpill: true,
  planWarnings: [SORT],
};
const CONN: T.DialectConnectionConfig = {
  adminUrl: "postgres://h/a",
  readOnlyUrl: "postgres://h/r",
};
const dialect: T.DialectAdapter = {
  dialect: DIALECT,
  parseAndValidateSelect: (sql) => Promise.resolve(sql === SQL.sql ? ok(AST) : err(REJECTED)),
  introspectSchema: () => Promise.resolve(CATALOG),
  executeReadOnly: (_db, _sql, _caps: T.ExecCaps) => Promise.resolve(ok(ROWS)),
  explainOnly: () => Promise.resolve(ok(PLAN)),
  profileEfficiency: (_db, _sql, _runs: T.ProfileOptions) => Promise.resolve(ok(WORK)),
  evalOnSyntheticInstance: (_instance, sqls) => Promise.resolve(ok(sqls.map(() => ok(IDS)))),
  close: () => Promise.resolve(),
};

const tokens = (parts: Partial<T.ModelTokenUsage>): T.ModelTokenUsage => {
  const none = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const zero = { ...none, cacheWrite1hTokens: 0, reasoningTokens: 0, outputTokens: 0 };
  return { ...zero, requestCount: 1, ...parts };
};
const priced = (usd: number): T.TrialCost => ({ kind: "priced", usd });
const USAGE: T.UsageByModel = { m: tokens({ uncachedInputTokens: 1_000_000 }) };
const BUSY: T.GateError = { code: "budget_exhausted", message: "25 of 25 queries used" };
const GATE_SEAL: T.GateSubmitData = { sealedAtNs: "7000000000" };
type GateReply = T.GateResponse<T.GateQueryData | T.GateSubmitData | T.ExplainResult>;
const REPLIES: readonly GateReply[] = [ok(GATE_SEAL), ok(PLAN), err(BUSY)];
const CALL: T.DbCallEntry = {
  offsetMs: 120,
  endpoint: "query",
  sql: SQL.sql,
  execMs: 2,
  rowCount: null,
  error: BUSY,
};
const SEALED: T.Submission = { kind: "sealed", sql: SQL.sql };
const TAINT: T.TaintReason = { kind: "unauthorized_model", detail: "claude-opus-5-5" };
const LEDGER: T.TrialLedger = {
  usageByModel: USAGE,
  trajectory: [CALL],
  ttfsMs: 120,
  ttfqMs: 2000,
  llmNetworkMs: 900,
  dbExecMs: 2,
  submission: SEALED,
  taintReasons: [TAINT],
};
const STYLE: T.ApiStyle = "anthropic-messages";
const LOOP: T.HarnessSpec = { kind: "api-agent", apiStyle: STYLE, maxTurns: 30 };
const PRESET: T.AgentPreset = {
  name: "claude",
  provider: PROVIDER,
  model: "m",
  allowedModels: ["m"],
  harness: LOOP,
};
const SOURCE: T.TaskSource = { repo: "defog-ai/sql-eval", path: "data/questions.csv", id: "12" };
const SPEC: T.TaskSpec = {
  id: TASK,
  track: TRACK,
  dbId: DB,
  dialect: DIALECT,
  question: "Which authors have no name?",
  evidence: null,
  goldSql: [SQL.sql],
  baselineSql: null,
  difficulty: HARD,
  featureTags: [TAG],
  efficiencyEligible: false,
  profiles: [SMOKE],
  source: SOURCE,
};
const MANIFEST: T.TaskManifest = { digestSha256: "ab".repeat(32), tasks: [SPEC] };
const DONE: T.ExecOutcome = { kind: "exited", exitCode: 0 };
const EXIT: T.HarnessExitInfo = { outcome: DONE, cliReportedUsage: USAGE };
const WITNESS: T.CounterexampleWitness = { instance: INSTANCE, gold: IDS, candidate: err(TIMEOUT) };
const MISMATCH: T.MismatchCategory = "duplicate_rows";
const STAGES: readonly T.Correctness[] = [
  { stage: "none", error: "no_submission" },
  { stage: "submitted", error: "timeout" },
  { stage: "exec_valid", error: MISMATCH, relaxedEx: true },
  { stage: "strict_ex", error: "hardcoded_literal" },
  { stage: "strict_ex", error: "coincidental_fp", witness: WITNESS },
  { stage: "verified_ex" },
];
const UNPROFILED: T.EfficiencyGrade = { kind: "profile_failed", error: TIMEOUT };
const GRADES: readonly T.GradeRecord[] = STAGES.map((correctness) => {
  const context = { track: TRACK, difficulty: HARD, featureTags: [TAG], detail: null };
  return { ...KEY, ...context, correctness, efficiency: UNPROFILED };
});
const RECORD: T.TrialRecord = {
  ...KEY,
  statsProvenance: WIRE,
  startedAtIso: "2026-12-11T10:00:00.000Z",
  exit: EXIT,
  ledger: LEDGER,
  cost: priced(1),
};
const SNAPSHOT: T.RunConfigSnapshot = {
  runId: RUN,
  startedAtIso: RECORD.startedAtIso,
  executionProfile: SMOKE,
  accessMode: MODE,
  augmentation: { profile: "raw", digestSha256: "cd".repeat(32) },
  agents: [PRESET],
  manifestSha256: MANIFEST.digestSha256,
  pricingSha256: "ef".repeat(32),
  sbxVersion: "0.56.0",
  templateDigest: "sha256:00",
  harnessVersions: { claude: "builtin" },
  dbSettings: { jit: "off" },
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

describe("contracts", () => {
  test.each([
    [isDbId, "defog_academic", true],
    [isDbId, 'x"; DROP DATABASE y; --', false],
    [isDbId, "a".repeat(64), false],
    [isTaskId, "bird:financial:89", true],
    [isTaskId, "has space", false],
    [isTrialToken, TOKEN, true],
    [isTrialToken, TOKEN.toUpperCase(), false],
    [isTrialToken, "trial_0f", false],
    [isRunId, RUN, true],
    [isRunId, "../escape", false],
  ] as const)("%p on %p is %p", (guard, raw, expected) => {
    expect(guard(raw)).toBe(expected);
  });

  test("every wire payload and run artifact survives a JSON round trip", () => {
    for (const sample of [AST, CATALOG, REPLIES, SQL, MANIFEST, RECORD, GRADES, SNAPSHOT]) {
      expect(JSON.parse(JSON.stringify(sample))).toEqual(sample);
    }
    const errors = STAGES.flatMap((stage): T.ErrorCategory[] => {
      return stage.stage === "verified_ex" ? [] : [stage.error];
    });
    expect(errors).toContain("coincidental_fp");
  });

  test("createDialect hands the connection to the registered factory and names a gap", async () => {
    const seen: T.DialectConnectionConfig[] = [];
    const factory: T.DialectFactory = (connection) => {
      seen.push(connection);
      return Promise.resolve(dialect);
    };
    const registered: DialectFactories = { postgres: factory };
    expect(await createDialect(DIALECT, CONN, registered)).toBe(dialect);
    expect(seen).toEqual([CONN]);
    const gap = createDialect(DIALECT, CONN, { postgres: null });
    const missing = await gap.catch((error: unknown) => error);
    expect(missing).toHaveProperty("message", expect.stringContaining('Dialect "postgres" has no'));
  });

  test("ports keep the signatures the Wave 1 lanes compile against", () => {
    const clock: T.Clock = { nowNs: () => BigInt(Bun.nanoseconds()) };
    const viaGlobalFetch: T.FetchFn = fetch;
    const price: T.CostFn = (usage) => config.computeCostUsd(usage, PRICES);
    expect(clock.nowNs()).toBeGreaterThan(0n);
    expect(viaGlobalFetch).toBe(fetch);
    expect(price(USAGE)).toEqual(priced(1));
    type Gate = T.TrialGatewayPort;
    type Box = T.SandboxRunner;
    type Materialized = Promise<T.MaterializedAugmentation>;
    expectTypeOf<Parameters<Gate["registerTrial"]>[0]>().toEqualTypeOf<T.TrialRegistration>();
    expectTypeOf<Parameters<Gate["finalizeTrial"]>>().toEqualTypeOf<[T.TrialToken, T.TrialExit]>();
    expectTypeOf<Parameters<Box["create"]>>().toEqualTypeOf<[T.SandboxSpec]>();
    expectTypeOf<Parameters<Box["copyIn"]>[1]>().toEqualTypeOf<readonly T.StagedFile[]>();
    expectTypeOf<Parameters<Box["exec"]>>().toEqualTypeOf<[T.SandboxHandle, T.SandboxCommand]>();
    expectTypeOf<ReturnType<Box["exec"]>>().toEqualTypeOf<Promise<T.ExecOutcome>>();
    expectTypeOf<Parameters<T.AgentHarness["runTrial"]>>().toEqualTypeOf<[T.TrialContext]>();
    expectTypeOf<Parameters<T.DatabaseAdmin["buildDatabase"]>>().toEqualTypeOf<
      [T.DbId, readonly string[], number]
    >();
    expectTypeOf<T.AugmentationMaterializer>().parameters.toEqualTypeOf<[T.AugmentationRequest]>();
    expectTypeOf<T.AugmentationMaterializer>().returns.toEqualTypeOf<Materialized>();
  });
});

describe("config", () => {
  const uncomment = (text: string, marker: string): string => {
    const at = text.indexOf(marker);
    return text.slice(0, at) + text.slice(at).replaceAll(/^# ?/gm, "");
  };

  test("agents.toml covers the 7 CLIs, the api-agent presets, and prices every model", async () => {
    const parsed: config.AgentsConfig = config.parseAgentsToml(await read("agents.toml"));
    const pricing = config.parsePricingToml(await read("pricing.toml"));
    const clis = parsed.agents.flatMap((a): T.CliHarnessId[] => {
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
    const [raw, extra]: readonly T.AugmentationProfile[] = config.parseProfilesToml(text, ROOTS);
    const lint: T.McpServerSpec | undefined = extra?.mcpServers["local_lint"];
    const pluginKeys: T.HarnessId[] = ["pi", "claude-code"];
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
    const keys: T.ProviderKeys = { xai: "k" };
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
