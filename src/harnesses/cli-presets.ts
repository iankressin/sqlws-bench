import type * as T from "../types.ts";
import { decodeJson, isJsonObject } from "./mcp-client.ts";

export const WORKSPACE_DIR = "/workspace";
const GUEST_GATEWAY_ORIGIN = "http://host.docker.internal";
const VERSION_PROBE_TIMEOUT_MS = 30_000;
const MAX_STREAM_LINE_CHARS = 4 * 1024 * 1024;

type JsonObject = Readonly<Record<string, unknown>>;
type TokenBuckets = Omit<T.ModelTokenUsage, "requestCount">;

// Each env name was confirmed in at least one CLI on this host: claude, codex, grok, hermes or pi.
interface ProviderRoute {
  readonly path: string;
  readonly baseUrlEnv: readonly string[];
  readonly keyEnv: readonly string[];
}

const PROVIDER_ROUTES: Readonly<Record<T.ProviderId, ProviderRoute>> = {
  anthropic: {
    path: "anthropic",
    baseUrlEnv: ["ANTHROPIC_BASE_URL"],
    keyEnv: ["ANTHROPIC_API_KEY"],
  },
  openai: {
    path: "openai/v1",
    baseUrlEnv: ["OPENAI_BASE_URL"],
    keyEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  },
  xai: {
    path: "xai/v1",
    baseUrlEnv: ["XAI_BASE_URL", "GROK_XAI_API_BASE_URL"],
    keyEnv: ["XAI_API_KEY"],
  },
  gemini: { path: "gemini", baseUrlEnv: ["GOOGLE_GEMINI_BASE_URL"], keyEnv: ["GEMINI_API_KEY"] },
  moonshot: {
    path: "moonshot/v1",
    baseUrlEnv: ["KIMI_BASE_URL"],
    keyEnv: ["MOONSHOT_API_KEY", "KIMI_API_KEY"],
  },
  openrouter: {
    path: "openrouter/v1",
    baseUrlEnv: ["OPENROUTER_BASE_URL"],
    keyEnv: ["OPENROUTER_API_KEY"],
  },
};

const PI_PROVIDER_NAMES: Readonly<Record<T.ProviderId, string>> = {
  anthropic: "anthropic",
  openai: "openai",
  xai: "xai",
  gemini: "google",
  moonshot: "moonshotai",
  openrouter: "openrouter",
};

interface PresetCall {
  readonly prompt: string;
  readonly model: string;
  readonly provider: T.ProviderId;
  readonly llmBaseUrl: string;
}

interface UsageFrame {
  readonly key: string;
  readonly model: string;
  readonly tokens: TokenBuckets;
}

type FrameReader = (event: JsonObject, line: number, presetModel: string) => UsageFrame | null;

interface CliPreset {
  readonly binary: string;
  readonly args: (call: PresetCall) => readonly string[];
  readonly version: RegExp;
  readonly frames: FrameReader | null;
}

function count(source: unknown, key: string): number {
  const value = isJsonObject(source) ? source[key] : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function text(source: unknown, key: string): string | null {
  const value = isJsonObject(source) ? source[key] : undefined;
  return typeof value === "string" && value !== "" ? value : null;
}

function anthropicTokens(usage: unknown): TokenBuckets {
  return {
    uncachedInputTokens: count(usage, "input_tokens"),
    cacheReadTokens: count(usage, "cache_read_input_tokens"),
    cacheWriteTokens: count(usage, "cache_creation_input_tokens"),
    reasoningTokens: count(usage, "reasoning_tokens"),
    outputTokens: count(usage, "output_tokens"),
  };
}

// Claude Code repeats an assistant message once per content block, so frames dedupe on message id.
const claudeFrames: FrameReader = (event, line, presetModel) => {
  const message = event["message"];
  if (event["type"] !== "assistant" || !isJsonObject(message)) return null;
  const key = text(message, "id") ?? `line:${line}`;
  const model = text(message, "model") ?? presetModel;
  return { key, model, tokens: anthropicTokens(message["usage"]) };
};

const grokFrames: FrameReader = (event, line, presetModel) => {
  if (event["type"] !== "usage") return null;
  const key = text(event, "messageId") ?? `line:${line}`;
  return { key, model: presetModel, tokens: anthropicTokens(event["usage"]) };
};

interface OpenAiCounts {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
}

// OpenAI-style counts include cached input in input and reasoning in output.
function openAiTokens(counts: OpenAiCounts): TokenBuckets {
  return {
    uncachedInputTokens: Math.max(0, counts.input - counts.cached),
    cacheReadTokens: counts.cached,
    cacheWriteTokens: 0,
    reasoningTokens: counts.reasoning,
    outputTokens: Math.max(0, counts.output - counts.reasoning),
  };
}

const codexFrames: FrameReader = (event, line, presetModel) => {
  if (event["type"] !== "turn.completed") return null;
  const usage = event["usage"];
  const tokens = openAiTokens({
    input: count(usage, "input_tokens"),
    cached: count(usage, "cached_input_tokens"),
    output: count(usage, "output_tokens"),
    reasoning: count(usage, "reasoning_output_tokens"),
  });
  return { key: `line:${line}`, model: presetModel, tokens };
};

const geminiFrames: FrameReader = (event, _line, presetModel) => {
  const stats = event["stats"];
  if (event["type"] !== "result" || !isJsonObject(stats)) return null;
  const tokens = openAiTokens({
    input: count(stats, "input_tokens"),
    cached: count(stats, "cached"),
    output: count(stats, "output_tokens"),
    reasoning: 0,
  });
  return { key: "result", model: presetModel, tokens };
};

// pi reports input without cache reads and counts reasoning inside output.
const piFrames: FrameReader = (event, line, presetModel) => {
  const message = event["message"];
  if (event["type"] !== "message_end" || !isJsonObject(message)) return null;
  if (message["role"] !== "assistant") return null;
  const usage = message["usage"];
  const reasoning = count(usage, "reasoning");
  return {
    key: `line:${line}`,
    model: text(message, "model") ?? presetModel,
    tokens: {
      uncachedInputTokens: count(usage, "input"),
      cacheReadTokens: count(usage, "cacheRead"),
      cacheWriteTokens: count(usage, "cacheWrite"),
      reasoningTokens: reasoning,
      outputTokens: Math.max(0, count(usage, "output") - reasoning),
    },
  };
};

const SEMVER_LINE = /^v?(\d+\.\d+\.\d+)\s*$/m;

const CLI_PRESETS: Readonly<Record<T.CliHarnessId, CliPreset>> = {
  "claude-code": {
    binary: "claude",
    args: (c) => [
      "-p",
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      c.model,
      c.prompt,
    ],
    version: /^(\d+\.\d+\.\d+) \(Claude Code\)/m,
    frames: claudeFrames,
  },
  codex: {
    binary: "codex",
    // codex ignores OPENAI_BASE_URL and reads the base URL from the openai_base_url config key.
    args: (c) => [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "--dangerously-bypass-approvals-and-sandbox",
      "-c",
      `openai_base_url=${JSON.stringify(c.llmBaseUrl)}`,
      "-m",
      c.model,
      c.prompt,
    ],
    version: /^codex-cli (\d+\.\d+\.\d+)/m,
    frames: codexFrames,
  },
  "gemini-cli": {
    binary: "gemini",
    args: (c) => ["-p", c.prompt, "--yolo", "--output-format", "stream-json", "-m", c.model],
    version: SEMVER_LINE,
    frames: geminiFrames,
  },
  "grok-cli": {
    binary: "grok",
    args: (c) => [
      "-p",
      c.prompt,
      "--always-approve",
      "--output-format",
      "streaming-json",
      "-m",
      c.model,
    ],
    // xAI's Grok Build prints "grok <semver> (<commit>, public <semver>)". Any other banner,
    // such as the unaffiliated grok-dev npm package, fails the match.
    version: /^grok (\d+\.\d+\.\d+) \([0-9a-f]+, public \d+\.\d+\.\d+\)/m,
    frames: grokFrames,
  },
  pi: {
    binary: "pi",
    args: (c) => [
      "-p",
      "--mode",
      "json",
      "--model",
      `${PI_PROVIDER_NAMES[c.provider]}/${c.model}`,
      c.prompt,
    ],
    version: SEMVER_LINE,
    frames: piFrames,
  },
  agy: {
    binary: "agy",
    args: (c) => [
      "-p",
      c.prompt,
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
      "--model",
      c.model,
    ],
    version: SEMVER_LINE,
    frames: claudeFrames,
  },
  hermes: {
    binary: "hermes",
    args: (c) => ["-z", c.prompt, "--yolo", "--provider", c.provider, "-m", c.model],
    version: /^Hermes Agent v(\d+\.\d+\.\d+)/m,
    frames: null,
  },
};

const TEMPLATE_SLOT = /\{([a-z_]+)\}/g;

function renderTemplate(template: readonly string[], call: PresetCall): readonly string[] {
  const slots: ReadonlyMap<string, string> = new Map([
    ["prompt", call.prompt],
    ["model", call.model],
    ["llm_base_url", call.llmBaseUrl],
  ]);
  return template.map((arg) =>
    arg.replace(TEMPLATE_SLOT, (_slot, name: string) => {
      const value = slots.get(name);
      if (value === undefined) throw new Error(`agents.toml args_template: unknown {${name}}`);
      return value;
    }),
  );
}

function presetArgv(harness: T.HarnessSpec, call: PresetCall): readonly string[] {
  switch (harness.kind) {
    case "cli": {
      const preset = CLI_PRESETS[harness.id];
      return [preset.binary, ...preset.args(call)];
    }
    case "cmd":
      return [harness.binary, ...renderTemplate(harness.argsTemplate, call)];
    case "api-agent":
      throw new Error("api-agent runs in-process and has no CLI invocation");
  }
}

function buildInvocation(input: T.TrialContext) {
  const { preset, token, augmentation } = input;
  const gateUrl = `${GUEST_GATEWAY_ORIGIN}:${input.gatewayPort}`;
  // The gateway reads the proxy user to learn which trial a refused CONNECT belongs to.
  const proxyUrl = gateUrl.replace("//", `//${token}:x@`);
  const route = PROVIDER_ROUTES[preset.provider];
  const llmBaseUrl = `${gateUrl}/llm/${token}/${route.path}`;
  const call = { prompt: input.prompt, model: preset.model, provider: preset.provider, llmBaseUrl };
  const env: Record<string, string> = {
    HTTPS_PROXY: proxyUrl,
    SQLBENCH_GATE_URL: gateUrl,
    SQLBENCH_TRIAL_TOKEN: token,
  };
  for (const name of route.baseUrlEnv) env[name] = llmBaseUrl;
  for (const name of route.keyEnv) env[name] = token;
  return {
    argv: [...presetArgv(preset.harness, call), ...augmentation.extraArgs],
    env: { ...env, ...augmentation.extraEnv },
  };
}

const NO_USAGE: T.ModelTokenUsage = {
  uncachedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  outputTokens: 0,
  requestCount: 0,
};

// Model names come from agent-controlled stream output, so a plain object would let
// "__proto__" or "constructor" hit inherited members instead of own keys.
function sumFrames(frames: Iterable<UsageFrame>): T.UsageByModel {
  const totals = new Map<string, T.ModelTokenUsage>();
  for (const { model, tokens } of frames) {
    const prior = totals.get(model) ?? NO_USAGE;
    totals.set(model, {
      uncachedInputTokens: prior.uncachedInputTokens + tokens.uncachedInputTokens,
      cacheReadTokens: prior.cacheReadTokens + tokens.cacheReadTokens,
      cacheWriteTokens: prior.cacheWriteTokens + tokens.cacheWriteTokens,
      reasoningTokens: prior.reasoningTokens + tokens.reasoningTokens,
      outputTokens: prior.outputTokens + tokens.outputTokens,
      requestCount: prior.requestCount + 1,
    });
  }
  return Object.fromEntries(totals);
}

function createUsageReader(read: FrameReader, presetModel: string) {
  const decoder = new TextDecoder();
  const frames = new Map<string, UsageFrame>();
  let pending = "";
  let line = 0;
  const take = (raw: string): void => {
    line += 1;
    const decoded = decodeJson(raw);
    if (!decoded.ok || !isJsonObject(decoded.value)) return;
    const frame = read(decoded.value, line, presetModel);
    if (frame !== null) frames.set(frame.key, frame);
  };
  return {
    push: (chunk: Uint8Array): void => {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > MAX_STREAM_LINE_CHARS) pending = "";
      for (const raw of lines) take(raw);
    },
    finish: (): T.UsageByModel | null => {
      take(pending + decoder.decode());
      return frames.size === 0 ? null : sumFrames(frames.values());
    },
  };
}

export function createCliHarness(runner: T.SandboxRunner): T.AgentHarness {
  return {
    async runTrial(ctx) {
      const { argv, env } = buildInvocation(ctx);
      const { harness } = ctx.preset;
      const read = harness.kind === "cli" ? CLI_PRESETS[harness.id].frames : null;
      const usage = read === null ? null : createUsageReader(read, ctx.preset.model);
      const outcome = await runner.exec(ctx.sandbox, {
        argv,
        env,
        cwd: WORKSPACE_DIR,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
        stdout: (chunk) => usage?.push(chunk),
        stderr: () => undefined,
      });
      return { outcome, cliReportedUsage: usage?.finish() ?? null };
    },
  };
}

export async function checkHarnessVersion(
  runner: T.SandboxRunner,
  sandbox: T.SandboxHandle,
  id: T.CliHarnessId,
): Promise<T.Result<string, string>> {
  const preset = CLI_PRESETS[id];
  const decoder = new TextDecoder();
  let banner = "";
  const outcome = await runner.exec(sandbox, {
    argv: [preset.binary, "--version"],
    env: {},
    cwd: WORKSPACE_DIR,
    timeoutMs: VERSION_PROBE_TIMEOUT_MS,
    signal: AbortSignal.timeout(VERSION_PROBE_TIMEOUT_MS),
    stdout: (chunk) => {
      banner += decoder.decode(chunk, { stream: true });
    },
    stderr: () => undefined,
  });
  const version = preset.version.exec(banner)?.[1];
  const clean = outcome.kind === "exited" && outcome.exitCode === 0;
  if (clean && version !== undefined) return { ok: true, value: version };
  const seen = `${JSON.stringify(outcome)} with banner ${JSON.stringify(banner.trim())}`;
  return { ok: false, error: `${id} --version was rejected: ${seen}` };
}

// One sandbox answers for every CLI harness the presets use. None is created when they use none.
export async function probeHarnessVersions(
  runner: T.SandboxRunner,
  presets: readonly T.AgentPreset[],
  spec: T.SandboxSpec,
): Promise<T.Result<Readonly<Record<string, string>>, string>> {
  const ids = presets.flatMap(({ harness }) => (harness.kind === "cli" ? [harness.id] : []));
  if (ids.length === 0) return { ok: true, value: {} };
  const sandbox = await runner.create(spec);
  try {
    const versions: Record<string, string> = {};
    for (const id of new Set(ids)) {
      const version = await checkHarnessVersion(runner, sandbox, id);
      if (!version.ok) return version;
      versions[id] = version.value;
    }
    return { ok: true, value: versions };
  } finally {
    await runner.destroy(sandbox);
  }
}
