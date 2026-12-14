import path from "node:path";
import { parseArgs } from "node:util";
import type * as T from "./types.ts";

const AGENTS_FILE = "agents.toml";
const PROFILES_FILE = "profiles.toml";
const PRICING_FILE = "pricing.toml";
const RAW_PROFILE = "raw";
const DEFAULT_CORPUS_DIR = "../corpus";
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 32;
const MAX_TRIAL_TIMEOUT_MS = 3_600_000;
const MAX_QUERY_BUDGET = 1_000;
const MAX_AGENT_TURNS = 200;
const MAX_USD_PER_MTOK = 10_000;
const TOKENS_PER_MTOK = 1_000_000;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const POSTGRES_URL = /^postgres(?:ql)?:\/\/\S+$/;
// Providers echo dated snapshot ids such as claude-haiku-4-5-20251001 or gpt-5-2025-08-07.
const SNAPSHOT_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

type Keys<K extends string> = Readonly<Record<K, true>>;

const PROVIDERS: Keys<T.ProviderId> = {
  anthropic: true,
  openai: true,
  xai: true,
  gemini: true,
  moonshot: true,
  openrouter: true,
};
const CLI_HARNESSES: Keys<T.CliHarnessId> = {
  "claude-code": true,
  codex: true,
  "gemini-cli": true,
  "grok-cli": true,
  pi: true,
  agy: true,
  hermes: true,
};
const API_STYLES: Keys<T.ApiStyle> = {
  "openai-chat": true,
  "openai-responses": true,
  "anthropic-messages": true,
  gemini: true,
};
const EXECUTION_PROFILES: Keys<T.ExecutionProfile> = { smoke: true, core: true, full: true };
const ACCESS_MODES: Keys<T.AccessMode> = { "live-db": true, "schema-only": true };
const TRACKS: readonly T.TrackId[] = ["functional", "dirty_schema", "warehouse", "optimize"];
const STRING_FLAGS =
  "corpus-dir tracks agents profile augmentation mode concurrency resume run compare-runs";

type Rates = Readonly<Record<Exclude<keyof T.ModelTokenUsage, "requestCount">, number>>;
export type PricingTable = ReadonlyMap<string, Rates>;

export interface AgentsConfig {
  readonly trialTimeoutMs: number;
  readonly queryBudget: number;
  readonly agents: readonly T.AgentPreset[];
}

export interface HostEnv {
  readonly providerKeys: T.ProviderKeys;
  readonly db: T.DialectConnectionConfig | null;
}

export type CliCommand =
  | { readonly kind: "help" }
  | { readonly kind: "prepare"; readonly corpusDir: string; readonly tracks: readonly T.TrackId[] }
  | { readonly kind: "setup-sandboxes"; readonly agents: readonly string[] | null }
  | { readonly kind: "verify-scorer"; readonly corpusDir: string }
  | {
      readonly kind: "run";
      readonly agents: readonly string[];
      readonly profile: T.ExecutionProfile;
      readonly augmentation: string;
      readonly accessMode: T.AccessMode;
      readonly concurrency: number;
      readonly resumeDir: string | null;
      readonly allowUnproxiedOauth: boolean;
    }
  | { readonly kind: "grade"; readonly runDir: string; readonly compareRunDirs: readonly string[] }
  | { readonly kind: "report"; readonly runDir: string };

type Table = Readonly<Record<string, unknown>>;
type Choices<K extends string> = Readonly<Record<K, unknown>>;

// A Node is one TOML table or the parsed argv flags. seen records the keys a parser read, so
// finish can reject a misspelled key instead of ignoring it.
interface Node {
  readonly file: string;
  readonly prefix: string;
  readonly table: Table;
  readonly seen: Set<string>;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

function fail(node: Node, key: string, problem: string): never {
  const got = JSON.stringify(node.table[key]) ?? "nothing";
  throw new ConfigError(`${node.file}: ${node.prefix}${key}: ${problem}, got ${got}`);
}

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function keysOf<K extends string>(table: Choices<K>): readonly K[] {
  const keys: K[] = [];
  for (const key in table) keys.push(key);
  return keys;
}

function take(node: Node, key: string): unknown {
  node.seen.add(key);
  return node.table[key];
}

function finish<V>(node: Node, value: V): V {
  const extra = Object.keys(node.table).find((key) => !node.seen.has(key));
  if (extra !== undefined) fail(node, extra, "unexpected key");
  return value;
}

function str(node: Node, key: string): string {
  const value = take(node, key);
  if (typeof value !== "string" || value === "") fail(node, key, "expected a non-empty string");
  return value;
}

function optStr(node: Node, key: string): string | null {
  return node.table[key] === undefined ? null : str(node, key);
}

function num(node: Node, key: string, range: { min: number; max: number; whole: boolean }): number {
  const value = take(node, key);
  const fits = typeof value === "number" && value >= range.min && value <= range.max;
  if (!fits || (range.whole && !Number.isInteger(value))) {
    const kind = range.whole ? "an integer" : "a number";
    fail(node, key, `expected ${kind} from ${range.min} to ${range.max}`);
  }
  return value;
}

function strList(node: Node, key: string): readonly string[] {
  const value = take(node, key) ?? [];
  if (!isList(value)) fail(node, key, "expected a list of non-empty strings");
  const items = value.filter((item): item is string => typeof item === "string" && item !== "");
  if (items.length !== value.length) fail(node, key, "expected a list of non-empty strings");
  return items;
}

function strMap(node: Node, key: string): Readonly<Record<string, string>> {
  const entries: [string, string][] = [];
  for (const [name, item] of Object.entries(child(node, key).table)) {
    if (typeof item !== "string") fail(node, key, "expected a table of strings");
    entries.push([name, item]);
  }
  return Object.fromEntries(entries);
}

function keyOf<K extends string>(table: Choices<K>, node: Node, key: string, fallback?: K): K {
  const value = take(node, key);
  if (value === undefined && fallback !== undefined) return fallback;
  const hit = keysOf(table).find((candidate) => candidate === value);
  return hit ?? fail(node, key, `expected one of ${keysOf(table).join("|")}`);
}

function child(node: Node, key: string): Node {
  const value = take(node, key) ?? {};
  if (!isTable(value)) fail(node, key, "expected a table");
  return { file: node.file, prefix: `${node.prefix}${key}.`, table: value, seen: new Set() };
}

function namedChildren(node: Node, key: string): readonly (readonly [string, Node])[] {
  const parent = child(node, key);
  return Object.keys(parent.table).map((name) => {
    if (!NAME_PATTERN.test(name)) fail(parent, name, "expected a name of [A-Za-z0-9._-]");
    return [name, child(parent, name)] as const;
  });
}

function parseToml(file: string, text: string): Node {
  let root: unknown;
  try {
    root = Bun.TOML.parse(text);
  } catch (cause) {
    throw new ConfigError(`${file}: invalid TOML syntax`, { cause });
  }
  if (!isTable(root)) throw new ConfigError(`${file}: expected a top-level TOML table`);
  return { file, prefix: "", table: root, seen: new Set() };
}

const HARNESS_PARSERS: Readonly<Record<T.HarnessSpec["kind"], (node: Node) => T.HarnessSpec>> = {
  cli: (node) => ({ kind: "cli", id: keyOf(CLI_HARNESSES, node, "harness") }),
  "api-agent": (node) => ({
    kind: "api-agent",
    apiStyle: keyOf(API_STYLES, node, "api_style"),
    maxTurns: num(node, "max_turns", { min: 1, max: MAX_AGENT_TURNS, whole: true }),
  }),
  cmd: (node) => ({
    kind: "cmd",
    binary: str(node, "binary"),
    argsTemplate: strList(node, "args_template"),
    rawEnv: strMap(node, "raw_env"),
    skillDir: optStr(node, "skill_dir"),
    mcpConfigTemplate: optStr(node, "mcp_config_template"),
  }),
};

function parseAgent(name: string, node: Node): T.AgentPreset {
  const model = str(node, "model");
  const listed = strList(node, "allowed_models");
  const allowedModels = listed.length === 0 ? [model] : listed;
  if (!allowedModels.includes(model)) {
    fail(node, "allowed_models", `expected a list that includes the model ${model}`);
  }
  const provider = keyOf(PROVIDERS, node, "provider");
  const harness = HARNESS_PARSERS[keyOf(HARNESS_PARSERS, node, "kind")](node);
  return finish(node, { name, provider, model, allowedModels, harness });
}

export function parseAgentsToml(text: string): AgentsConfig {
  const root = parseToml(AGENTS_FILE, text);
  const agents = namedChildren(root, "agents").map(([name, node]) => parseAgent(name, node));
  if (agents.length === 0) fail(root, "agents", "expected at least one agent table");
  const timeout = { min: 1, max: MAX_TRIAL_TIMEOUT_MS, whole: true };
  const trialTimeoutMs = num(root, "trial_timeout_ms", timeout);
  const queryBudget = num(root, "query_budget", { min: 0, max: MAX_QUERY_BUDGET, whole: true });
  return finish(root, { trialTimeoutMs, queryBudget, agents });
}

const MCP_PARSERS: Readonly<Record<T.McpServerSpec["transport"], (node: Node) => T.McpServerSpec>> =
  {
    http: (node) =>
      fail(node, "transport", 'expected "stdio": the gateway has no /mcp/<trial_token>/ route'),
    stdio: (node) => ({
      transport: "stdio",
      command: str(node, "command"),
      args: strList(node, "args"),
      env: strMap(node, "env"),
    }),
  };

function isHarnessId(value: string): value is T.HarnessId {
  return value === "api-agent" || value.startsWith("cmd:") || Object.hasOwn(CLI_HARNESSES, value);
}

interface PathRoots {
  readonly baseDir: string;
  readonly homeDir: string;
}

function parseProfile(name: string, node: Node, roots: PathRoots): T.AugmentationProfile {
  const resolve = (raw: string): string =>
    raw.startsWith("~/")
      ? path.join(roots.homeDir, raw.slice(2))
      : path.resolve(roots.baseDir, raw);
  const pluginNode = child(node, "plugins");
  const plugins: Partial<Record<T.HarnessId, readonly string[]>> = {};
  for (const harness of Object.keys(pluginNode.table)) {
    if (!isHarnessId(harness)) fail(pluginNode, harness, "expected a harness id as the key");
    plugins[harness] = strList(pluginNode, harness).map(resolve);
  }
  const mcpServers = namedChildren(node, "mcp_servers").map(([server, spec]) => {
    const parsed = MCP_PARSERS[keyOf(MCP_PARSERS, spec, "transport")](spec);
    return [server, finish(spec, parsed)] as const;
  });
  const instructions = optStr(node, "instructions_file");
  const profile: T.AugmentationProfile = {
    name,
    description: str(node, "description"),
    skills: strList(node, "skills").map(resolve),
    mcpServers: Object.fromEntries(mcpServers),
    instructionsFile: instructions === null ? null : resolve(instructions),
    plugins,
    extraBinaries: strList(node, "extra_binaries").map(resolve),
  };
  // The raw baseline must stay sterile, so any key beyond its description is a config error.
  const extra = Object.keys(node.table).find((key) => key !== "description");
  if (name === RAW_PROFILE && extra !== undefined) {
    fail(node, extra, "expected the raw profile to declare only a description");
  }
  return finish(node, profile);
}

export function parseProfilesToml(
  text: string,
  roots: PathRoots,
): readonly T.AugmentationProfile[] {
  const root = parseToml(PROFILES_FILE, text);
  const nodes = namedChildren(root, "profiles");
  const profiles = nodes.map(([name, node]) => parseProfile(name, node, roots));
  if (!profiles.some((profile) => profile.name === RAW_PROFILE)) {
    fail(root, "profiles", `expected a profile named ${RAW_PROFILE}`);
  }
  return finish(root, profiles);
}

export function parsePricingToml(text: string): PricingTable {
  const root = parseToml(PRICING_FILE, text);
  const models = child(root, "models");
  const usd = { min: 0, max: MAX_USD_PER_MTOK, whole: false };
  const table = new Map<string, Rates>();
  for (const id of Object.keys(models.table)) {
    const node = child(models, id);
    const rates: Rates = {
      uncachedInputTokens: num(node, "input", usd),
      cacheReadTokens: num(node, "cache_read", usd),
      cacheWriteTokens: num(node, "cache_write", usd),
      cacheWrite1hTokens: num(node, "cache_write_1h", usd),
      reasoningTokens: num(node, "reasoning", usd),
      outputTokens: num(node, "output", usd),
    };
    str(node, "as_of");
    str(node, "source");
    table.set(id, finish(node, rates));
  }
  if (table.size === 0) fail(root, "models", "expected at least one model table");
  return finish(root, table);
}

export function computeCostUsd(usageByModel: T.UsageByModel, pricing: PricingTable): T.TrialCost {
  const unpriced: string[] = [];
  let usdTimesMTok = 0;
  // Float addition is order-sensitive, so models are summed in sorted order.
  for (const model of Object.keys(usageByModel).sort()) {
    const usage = usageByModel[model];
    const rates = pricing.get(model) ?? pricing.get(model.replace(SNAPSHOT_SUFFIX, ""));
    if (usage === undefined) continue;
    if (rates === undefined) {
      unpriced.push(model);
      continue;
    }
    for (const bucket of keysOf(rates)) usdTimesMTok += usage[bucket] * rates[bucket];
  }
  if (unpriced.length > 0) return { kind: "unpriced", models: unpriced };
  return { kind: "priced", usd: usdTimesMTok / TOKENS_PER_MTOK };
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
  const providerKeys: Partial<Record<T.ProviderId, string>> = {};
  for (const provider of keysOf(PROVIDERS)) {
    const value = env[`${provider.toUpperCase()}_API_KEY`];
    if (value !== undefined && value !== "") providerKeys[provider] = value;
  }
  const adminUrl = envDbUrl(env, "BENCH_PG_ADMIN_URL");
  const readOnlyUrl = envDbUrl(env, "BENCH_PG_READONLY_URL");
  if ((adminUrl === null) !== (readOnlyUrl === null)) {
    const missing = adminUrl === null ? "BENCH_PG_ADMIN_URL" : "BENCH_PG_READONLY_URL";
    throw new ConfigError(`env: ${missing}: expected both database URLs or neither, got one`);
  }
  const db = adminUrl !== null && readOnlyUrl !== null ? { adminUrl, readOnlyUrl } : null;
  return { providerKeys, db };
}

function csv(node: Node, key: string): readonly string[] | null {
  const raw = optStr(node, key);
  if (raw === null) return null;
  const items = raw.split(",").map((item) => item.trim());
  if (items.includes("")) fail(node, key, "expected a comma-separated list with no empty item");
  return items;
}

function parseRunFlags(flags: Node): CliCommand {
  const concurrency = optStr(flags, "concurrency") ?? String(DEFAULT_CONCURRENCY);
  const workers = /^\d+$/.test(concurrency) ? Number(concurrency) : 0;
  if (workers < 1 || workers > MAX_CONCURRENCY) {
    fail(flags, "concurrency", `expected an integer from 1 to ${MAX_CONCURRENCY}`);
  }
  return {
    kind: "run",
    agents: csv(flags, "agents") ?? fail(flags, "agents", "expected a list of agent names"),
    profile: keyOf(EXECUTION_PROFILES, flags, "profile", "smoke"),
    augmentation: optStr(flags, "augmentation") ?? RAW_PROFILE,
    accessMode: keyOf(ACCESS_MODES, flags, "mode", "live-db"),
    concurrency: workers,
    resumeDir: optStr(flags, "resume"),
    allowUnproxiedOauth: take(flags, "allow-unproxied-oauth") === true,
  };
}

type CommandParser = (flags: Node) => CliCommand;

const COMMANDS: Readonly<Record<Exclude<CliCommand["kind"], "help">, CommandParser>> = {
  prepare: (flags) => {
    const numbers = csv(flags, "tracks");
    const pick = (number: string): T.TrackId =>
      TRACKS[Number(number) - 1] ?? fail(flags, "tracks", "expected numbers from 1 to 4");
    const corpusDir = optStr(flags, "corpus-dir") ?? DEFAULT_CORPUS_DIR;
    return { kind: "prepare", corpusDir, tracks: numbers === null ? TRACKS : numbers.map(pick) };
  },
  "setup-sandboxes": (flags) => ({ kind: "setup-sandboxes", agents: csv(flags, "agents") }),
  "verify-scorer": (flags) => ({
    kind: "verify-scorer",
    corpusDir: optStr(flags, "corpus-dir") ?? DEFAULT_CORPUS_DIR,
  }),
  run: parseRunFlags,
  grade: (flags) => ({
    kind: "grade",
    runDir: str(flags, "run"),
    compareRunDirs: csv(flags, "compare-runs") ?? [],
  }),
  report: (flags) => ({ kind: "report", runDir: str(flags, "run") }),
};

function parseFlags(args: readonly string[]): Node {
  const options = {
    ...Object.fromEntries(
      STRING_FLAGS.split(" ").map((flag) => [flag, { type: "string" }] as const),
    ),
    "allow-unproxied-oauth": { type: "boolean" },
  } as const;
  try {
    const parsed = parseArgs({ args: [...args], options, strict: true, allowPositionals: false });
    return { file: "argv", prefix: "--", table: parsed.values, seen: new Set() };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : "invalid arguments";
    throw new ConfigError(`argv: ${detail}`, { cause });
  }
}

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const [name, ...rest] = argv;
  if (name === undefined || name === "--help" || name === "-h") return { kind: "help" };
  const head: Node = { file: "argv", prefix: "", table: { command: name }, seen: new Set() };
  const command = keyOf(COMMANDS, head, "command");
  const flags = parseFlags(rest);
  return finish(flags, COMMANDS[command](flags));
}
