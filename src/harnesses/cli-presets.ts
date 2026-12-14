import type { Result } from "../types/result.ts";
import type { ProviderId } from "../types/gateway.ts";
import { llmPath } from "../types/gateway-paths.ts";
import type {
  AgentHarness,
  AgentPreset,
  CliHarnessId,
  HarnessSpec,
  TrialContext,
} from "../types/harness.ts";
import type { SandboxHandle, SandboxRunner, SandboxSpec } from "../types/sandbox.ts";
import {
  claudeFrames,
  codexFrames,
  createUsageReader,
  type FrameReader,
  geminiFrames,
  grokFrames,
  piFrames,
} from "./cli-usage.ts";

export const WORKSPACE_DIR = "/workspace";
const GUEST_GATEWAY_ORIGIN = "http://host.docker.internal";
const VERSION_PROBE_TIMEOUT_MS = 30_000;

// Each env name was confirmed in at least one CLI on this host: claude, codex, grok, hermes or pi.
interface ProviderRoute {
  readonly basePath: string;
  readonly baseUrlEnv: readonly string[];
  readonly keyEnv: readonly string[];
}

const PROVIDER_ROUTES: Readonly<Record<ProviderId, ProviderRoute>> = {
  anthropic: {
    basePath: "",
    baseUrlEnv: ["ANTHROPIC_BASE_URL"],
    keyEnv: ["ANTHROPIC_API_KEY"],
  },
  openai: {
    basePath: "/v1",
    baseUrlEnv: ["OPENAI_BASE_URL"],
    keyEnv: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  },
  xai: {
    basePath: "/v1",
    baseUrlEnv: ["XAI_BASE_URL", "GROK_XAI_API_BASE_URL"],
    keyEnv: ["XAI_API_KEY"],
  },
  gemini: { basePath: "", baseUrlEnv: ["GOOGLE_GEMINI_BASE_URL"], keyEnv: ["GEMINI_API_KEY"] },
  moonshot: {
    basePath: "/v1",
    baseUrlEnv: ["KIMI_BASE_URL"],
    keyEnv: ["MOONSHOT_API_KEY", "KIMI_API_KEY"],
  },
  openrouter: {
    basePath: "/v1",
    baseUrlEnv: ["OPENROUTER_BASE_URL"],
    keyEnv: ["OPENROUTER_API_KEY"],
  },
};

const PI_PROVIDER_NAMES: Readonly<Record<ProviderId, string>> = {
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
  readonly provider: ProviderId;
  readonly llmBaseUrl: string;
}

interface CliPreset {
  readonly binary: string;
  readonly args: (call: PresetCall) => readonly string[];
  readonly version: RegExp;
  readonly frames: FrameReader | null;
}

const SEMVER_LINE = /^v?(\d+\.\d+\.\d+)\s*$/m;

const CLI_PRESETS: Readonly<Record<CliHarnessId, CliPreset>> = {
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

function presetArgv(harness: HarnessSpec, call: PresetCall): readonly string[] {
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

function buildInvocation(input: TrialContext) {
  const { preset, token, augmentation } = input;
  const gateUrl = `${GUEST_GATEWAY_ORIGIN}:${input.gatewayPort}`;
  // The gateway reads the proxy user to learn which trial a refused CONNECT belongs to.
  const proxyUrl = gateUrl.replace("//", `//${token}:x@`);
  const route = PROVIDER_ROUTES[preset.provider];
  const llmBaseUrl = `${gateUrl}${llmPath(token, preset.provider, route.basePath)}`;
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

export function createCliHarness(runner: SandboxRunner): AgentHarness {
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
  runner: SandboxRunner,
  sandbox: SandboxHandle,
  id: CliHarnessId,
): Promise<Result<string, string>> {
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
  runner: SandboxRunner,
  presets: readonly AgentPreset[],
  spec: SandboxSpec,
): Promise<Result<Readonly<Record<string, string>>, string>> {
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
