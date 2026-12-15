import path from "node:path";
import { parseArgs } from "node:util";
import type { ExecutionProfile, TrackId } from "./types/task.ts";
import type { AccessMode } from "./types/gateway.ts";
import type {
  AgentPreset,
  AugmentationProfile,
  HarnessId,
  HarnessSpec,
  McpServerSpec,
} from "./types/harness.ts";
import { isJsonList, isJsonObject, type JsonObject } from "./types/json.ts";
import { SNAPSHOT_SUFFIX, type ModelTokenUsage, type UsageByModel } from "./types/usage.ts";
import {
  ACCESS_MODES,
  API_STYLES,
  CLI_HARNESS_IDS,
  EXECUTION_PROFILES,
  PROVIDER_IDS,
  TRACK_IDS,
} from "./types/members.ts";
import type { TrialCost } from "./types/trial.ts";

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

const TRACKS = keysOf(TRACK_IDS);
const STRING_FLAGS =
  "corpus-dir tracks agents profile augmentation mode concurrency resume run compare-runs";

type Rates = Readonly<Record<Exclude<keyof ModelTokenUsage, "requestCount">, number>>;
export type PricingTable = ReadonlyMap<string, Rates>;

export interface AgentsConfig {
  readonly trialTimeoutMs: number;
  readonly queryBudget: number;
  readonly agents: readonly AgentPreset[];
}

export type CliCommand =
  | { readonly kind: "help" }
  | { readonly kind: "prepare"; readonly corpusDir: string; readonly tracks: readonly TrackId[] }
  | { readonly kind: "setup-sandboxes"; readonly agents: readonly string[] | null }
  | { readonly kind: "verify-scorer"; readonly corpusDir: string }
  | {
      readonly kind: "run";
      readonly agents: readonly string[];
      readonly profile: ExecutionProfile;
      readonly tracks: readonly TrackId[];
      readonly augmentation: string;
      readonly accessMode: AccessMode;
      readonly concurrency: number;
      readonly resumeDir: string | null;
      readonly allowUnproxiedOauth: boolean;
    }
  | { readonly kind: "grade"; readonly runDir: string; readonly compareRunDirs: readonly string[] }
  | {
      readonly kind: "report";
      readonly runDir: string;
      readonly compareRunDirs: readonly string[];
    };

// A Node is one TOML table or the parsed argv flags. seen records the keys a parser read, so
// finish can reject a misspelled key instead of ignoring it.
interface Node {
  readonly file: string;
  readonly prefix: string;
  readonly table: JsonObject;
  readonly seen: Set<string>;
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

function fail(node: Node, key: string, problem: string): never {
  const got = JSON.stringify(node.table[key]) ?? "nothing";
  throw new ConfigError(`${node.file}: ${node.prefix}${key}: ${problem}, got ${got}`);
}

export function keysOf<K extends string>(table: Readonly<Record<K, unknown>>): readonly K[] {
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
  if (!isJsonList(value)) fail(node, key, "expected a list of non-empty strings");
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

function keyOf<K extends string>(
  table: Readonly<Record<K, unknown>>,
  node: Node,
  key: string,
  fallback?: K,
): K {
  const value = take(node, key);
  if (value === undefined && fallback !== undefined) return fallback;
  const hit = keysOf(table).find((candidate) => candidate === value);
  return hit ?? fail(node, key, `expected one of ${keysOf(table).join("|")}`);
}

function child(node: Node, key: string): Node {
  const value = take(node, key) ?? {};
  if (!isJsonObject(value)) fail(node, key, "expected a table");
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
  if (!isJsonObject(root)) throw new ConfigError(`${file}: expected a top-level TOML table`);
  return { file, prefix: "", table: root, seen: new Set() };
}

const HARNESS_PARSERS: Readonly<Record<HarnessSpec["kind"], (node: Node) => HarnessSpec>> = {
  cli: (node) => ({ kind: "cli", id: keyOf(CLI_HARNESS_IDS, node, "harness") }),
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

function parseAgent(name: string, node: Node): AgentPreset {
  const model = str(node, "model");
  const listed = strList(node, "allowed_models");
  const allowedModels = listed.length === 0 ? [model] : listed;
  if (!allowedModels.includes(model)) {
    fail(node, "allowed_models", `expected a list that includes the model ${model}`);
  }
  const provider = keyOf(PROVIDER_IDS, node, "provider");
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

const MCP_PARSERS: Readonly<Record<McpServerSpec["transport"], (node: Node) => McpServerSpec>> = {
  http: (node) =>
    fail(node, "transport", 'expected "stdio": the gateway has no /mcp/<trial_token>/ route'),
  stdio: (node) => ({
    transport: "stdio",
    command: str(node, "command"),
    args: strList(node, "args"),
    env: strMap(node, "env"),
  }),
};

function isHarnessId(value: string): value is HarnessId {
  return value === "api-agent" || value.startsWith("cmd:") || Object.hasOwn(CLI_HARNESS_IDS, value);
}

interface PathRoots {
  readonly baseDir: string;
  readonly homeDir: string;
}

function parseProfile(name: string, node: Node, roots: PathRoots): AugmentationProfile {
  const resolve = (raw: string): string =>
    raw.startsWith("~/")
      ? path.join(roots.homeDir, raw.slice(2))
      : path.resolve(roots.baseDir, raw);
  const optPath = (key: string): string | null => {
    const raw = optStr(node, key);
    return raw === null ? null : resolve(raw);
  };
  const pluginNode = child(node, "plugins");
  const plugins: Partial<Record<HarnessId, readonly string[]>> = {};
  for (const harness of Object.keys(pluginNode.table)) {
    if (!isHarnessId(harness)) fail(pluginNode, harness, "expected a harness id as the key");
    plugins[harness] = strList(pluginNode, harness).map(resolve);
  }
  const mcpServers = namedChildren(node, "mcp_servers").map(([server, spec]) => {
    const parsed = MCP_PARSERS[keyOf(MCP_PARSERS, spec, "transport")](spec);
    return [server, finish(spec, parsed)] as const;
  });
  const profile: AugmentationProfile = {
    name,
    description: str(node, "description"),
    skills: strList(node, "skills").map(resolve),
    mcpServers: Object.fromEntries(mcpServers),
    instructionsFile: optPath("instructions_file"),
    plugins,
    extraBinaries: strList(node, "extra_binaries").map(resolve),
    sqlwsSchemas: optPath("sqlws_schemas"),
  };
  // The raw baseline must stay sterile, so any key beyond its description is a config error.
  const extra = Object.keys(node.table).find((key) => key !== "description");
  if (name === RAW_PROFILE && extra !== undefined) {
    fail(node, extra, "expected the raw profile to declare only a description");
  }
  return finish(node, profile);
}

export function parseProfilesToml(text: string, roots: PathRoots): readonly AugmentationProfile[] {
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

export function computeCostUsd(usageByModel: UsageByModel, pricing: PricingTable): TrialCost {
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

function csv(node: Node, key: string): readonly string[] | null {
  const raw = optStr(node, key);
  if (raw === null) return null;
  const items = raw.split(",").map((item) => item.trim());
  if (items.includes("")) fail(node, key, "expected a comma-separated list with no empty item");
  return items;
}

function trackList(flags: Node): readonly TrackId[] {
  const pick = (number: string): TrackId =>
    TRACKS[Number(number) - 1] ??
    fail(flags, "tracks", `expected numbers from 1 to ${TRACKS.length}`);
  return csv(flags, "tracks")?.map(pick) ?? TRACKS;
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
    tracks: trackList(flags),
    augmentation: optStr(flags, "augmentation") ?? RAW_PROFILE,
    accessMode: keyOf(ACCESS_MODES, flags, "mode", "live-db"),
    concurrency: workers,
    resumeDir: optStr(flags, "resume"),
    allowUnproxiedOauth: take(flags, "allow-unproxied-oauth") === true,
  };
}

type CommandParser = (flags: Node) => CliCommand;

const COMMANDS: Readonly<Record<Exclude<CliCommand["kind"], "help">, CommandParser>> = {
  prepare: (flags) => ({
    kind: "prepare",
    corpusDir: optStr(flags, "corpus-dir") ?? DEFAULT_CORPUS_DIR,
    tracks: trackList(flags),
  }),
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
  report: (flags) => ({
    kind: "report",
    runDir: str(flags, "run"),
    compareRunDirs: csv(flags, "compare-runs") ?? [],
  }),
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
