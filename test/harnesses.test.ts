import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AUDIT_RULE } from "../src/harnesses/api-agent.ts";
import { checkHarnessVersion } from "../src/harnesses/cli-presets.ts";
import * as Trials from "../src/harnesses/trial-runner.ts";
import { isTrialToken } from "../src/types/ids.ts";
import type { ProviderId } from "../src/types/gateway.ts";
import type {
  AgentPreset,
  CliHarnessId,
  HarnessSpec,
  MaterializedAugmentation,
  TrialContext,
} from "../src/types/harness.ts";
import type { SandboxCommand, SandboxRunner, SandboxSpec } from "../src/types/sandbox.ts";
import { isJsonObject } from "../src/types/json.ts";
import type { ModelTokenUsage, UsageByModel } from "../src/types/usage.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const at = (value: unknown, key: string) => (isJsonObject(value) ? value[key] : undefined);
const toolNames = (body: unknown) =>
  [at(body, "tools")].flat().map((tool) => at(tool, "name") ?? at(at(tool, "function"), "name"));
const failureOf = (run: Promise<unknown>) => run.then(() => "resolved", String);

function usage(...counts: readonly number[]): ModelTokenUsage {
  const [uncachedInputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0] = counts;
  const [, , , reasoningTokens = 0, outputTokens = 0, requestCount = 1, oneHour = 0] = counts;
  const input = { uncachedInputTokens, cacheReadTokens, cacheWriteTokens };
  return { ...input, cacheWrite1hTokens: oneHour, reasoningTokens, outputTokens, requestCount };
}

type Call = { readonly name: string; readonly args: Readonly<Record<string, unknown>> };
type Turns = readonly (readonly Call[])[];
interface Fake {
  script: Turns;
  llm: { readonly path: string; readonly headers: Headers; readonly body: unknown }[];
  gate: { readonly endpoint: string; readonly sql: string }[];
  mcp: string[];
}

const fake: Fake = { script: [], llm: [], gate: [], mcp: [] };
const reset = (script: Turns) => void Object.assign(fake, { script, llm: [], gate: [], mcp: [] });

const named = (c: Call) => ({ name: c.name, arguments: JSON.stringify(c.args) });
const REPLIES: Readonly<Record<string, (calls: readonly Call[]) => unknown>> = {
  messages: (calls) => ({
    content: calls.map((c) => ({ type: "tool_use", id: c.name, name: c.name, input: c.args })),
  }),
  completions: (calls) => {
    const fn = (c: Call) => ({ id: c.name, function: named(c) });
    return { choices: [{ message: { role: "assistant", tool_calls: calls.map(fn) } }] };
  },
  responses: (calls) => {
    const fn = (c: Call) => ({ type: "function_call", call_id: c.name, ...named(c) });
    return { output: calls.map(fn) };
  },
  gemini: (calls) => {
    const parts = calls.map((c) => ({ functionCall: { name: c.name, args: c.args } }));
    return { candidates: [{ content: { role: "model", parts } }] };
  },
};

const GATE_VALUES: Readonly<Record<string, unknown>> = {
  query: { columns: ["n"], rows: [["7"]], truncated: false, execMs: 1, queriesRemaining: 24 },
  explain: { planSummary: "Seq Scan on orders", execMs: 0 },
  submit: { sealedAtNs: "1" },
};

function mcpReply(message: unknown, headers: Headers): Response {
  const method = String(at(message, "method"));
  fake.mcp.push(`${method} ${headers.get("mcp-session-id") ?? "-"} ${headers.get("host")}`);
  if (at(message, "id") === undefined) return new Response(null, { status: 202 });
  const sql = String(at(at(at(message, "params"), "arguments"), "sql"));
  const inputSchema = { type: "object", properties: { sql: { type: "string" } } };
  const result = {
    initialize: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "l" } },
    "tools/list": { tools: [{ name: "lint", description: "Lint SQL.", inputSchema }] },
    "tools/call": { content: [{ type: "text", text: `lint ok: ${sql}` }] },
  }[method];
  const data = JSON.stringify({ jsonrpc: "2.0", id: at(message, "id"), result });
  const sse = { "content-type": "text/event-stream", "mcp-session-id": "s1" };
  return new Response(`event: message\ndata: ${data}\n\n`, { headers: sse });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    const body: unknown = await request.json();
    if (pathname.startsWith("/llm/")) {
      fake.llm.push({ path: pathname, headers: request.headers, body });
      const style = pathname.endsWith(":generateContent") ? "gemini" : pathname.split("/").pop();
      return Response.json(REPLIES[style ?? ""]?.(fake.script[fake.llm.length - 1] ?? []));
    }
    if (!pathname.startsWith("/db/")) return mcpReply(body, request.headers);
    const endpoint = pathname.split("/")[3] ?? "";
    fake.gate.push({ endpoint, sql: String(at(body, "sql")) });
    return Response.json({ ok: true, value: GATE_VALUES[endpoint] });
  },
});
const tmp = await mkdtemp(path.join(os.tmpdir(), "sqlbench-harnesses-"));
afterAll(() => server.stop(true));

const PORT = server.port ?? 0;
const GUEST = `http://host.docker.internal:${PORT}`;
const TOKEN = brand(isTrialToken, `trial_${"ab".repeat(16)}`);
const PROMPT = "Solve the SQL task in /workspace/TASK.md.";
const NONE = { extraArgs: [], extraEnv: {}, skillDirs: [], mcpServers: {}, instructions: null };
const RAW: MaterializedAugmentation = { ...NONE, files: [], profile: "raw", digestSha256: "" };
const AUGMENTED = { ...RAW, extraArgs: ["--strict-mcp-config"], extraEnv: { HOME: "/tmp/clean" } };

function preset(name: string, provider: ProviderId, harness: HarnessSpec): AgentPreset {
  return { name, provider, model: "m-1", allowedModels: ["m-1"], harness };
}

function context(agent: AgentPreset, extra: Partial<TrialContext> = {}): TrialContext {
  const trial = { token: TOKEN, prompt: PROMPT, accessMode: "live-db", augmentation: RAW } as const;
  const where = { sandbox: { name: "s" }, gatewayPort: PORT, timeoutMs: 9_000 };
  return { ...trial, ...where, preset: agent, signal: new AbortController().signal, ...extra };
}

function cliRunner(stdout = ""): SandboxRunner & { readonly commands: SandboxCommand[] } {
  const commands: SandboxCommand[] = [];
  const bytes = new TextEncoder().encode(stdout);
  const exec: SandboxRunner["exec"] = (_sandbox, command) => {
    commands.push(command);
    for (let i = 0; i < bytes.length; i += 7) command.stdout(bytes.subarray(i, i + 7));
    return Promise.resolve({ kind: "exited", exitCode: 0 });
  };
  const create = (spec: SandboxSpec) => Promise.resolve({ name: spec.name });
  const idle = () => Promise.resolve();
  const none = () => Promise.resolve(null);
  return { commands, create, exec, copyIn: idle, destroy: idle, extractFile: none };
}

const agent = Trials.createAgentHarness(cliRunner(), fetch);
const API = preset("api", "openai", { kind: "api-agent", apiStyle: "openai-chat", maxTurns: 30 });

test.each([
  ["anthropic-messages", "anthropic", "live-db", "x-api-key"],
  ["openai-chat", "xai", "schema-only", "authorization"],
  ["openai-responses", "openai", "live-db", "authorization"],
  ["gemini", "gemini", "schema-only", "x-goog-api-key"],
] as const)("api-agent %s runs run_sql then submit_sql in two turns", async (...row) => {
  const [apiStyle, provider, accessMode, authHeader] = row;
  const explore = { name: "run_sql", args: { sql: "SELECT count(*) FROM orders" } };
  reset([[explore], [{ name: "submit_sql", args: { sql: "SELECT 7" } }], [explore]]);
  const api = preset("api", provider, { kind: "api-agent", apiStyle, maxTurns: 30 });
  const exit = await agent.runTrial(context(api, { accessMode }));
  expect(exit).toEqual({ outcome: { kind: "exited", exitCode: 0 }, cliReportedUsage: null });
  const prefix = `/llm/${TOKEN}/${provider}/`;
  expect(fake.llm.map((request) => request.path.startsWith(prefix))).toEqual([true, true]);
  const endpoint = accessMode === "live-db" ? "query" : "explain";
  const submitted = { endpoint: "submit", sql: "SELECT 7" };
  expect(fake.gate).toEqual([{ endpoint, sql: explore.args.sql }, submitted]);
  const fedBack = accessMode === "live-db" ? "queriesRemaining" : "Seq Scan on orders";
  expect(JSON.stringify(fake.llm[1]?.body)).toContain(fedBack);
  expect(JSON.stringify(fake.llm[0]?.body)).toContain(AUDIT_RULE);
  for (const request of fake.llm) expect(request.headers.get(authHeader)).toContain(TOKEN);
});

test("oneshot api-agent offers only submit_sql and stops after one turn", async () => {
  reset([[{ name: "run_sql", args: { sql: "SELECT 1" } }], [{ name: "submit_sql", args: {} }]]);
  const harness = { kind: "api-agent", apiStyle: "anthropic-messages", maxTurns: 1 } as const;
  await agent.runTrial(context(preset("oneshot", "anthropic", harness)));
  expect(fake.llm.map((request) => toolNames(request.body))).toEqual([["submit_sql"]]);
  expect(fake.gate).toEqual([]);
});

test("augmented api-agent bridges skills, instructions and gateway MCP tools", async () => {
  const dir = path.join(tmp, "pg-tuning");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), "---\ndescription: Tune.\n---\nPrefer EXISTS.\n");
  const lint = { name: "lint__lint", args: { sql: "SELECT 7" } };
  const read = { name: "read_skill", args: { name: "pg-tuning" } };
  const submit = { name: "submit_sql", args: lint.args };
  reset([[{ name: "list_skills", args: {} }, read, lint], [submit]]);
  const url = `http://127.0.0.1:${PORT}/mcp/${TOKEN}/lint`;
  const mcpServers = { lint: { transport: "http", url } } as const;
  const augmentation = { ...RAW, skillDirs: [dir], mcpServers, instructions: "Qualify columns." };
  await agent.runTrial(context(API, { augmentation }));
  const offered = ["run_sql", "submit_sql", "list_skills", "read_skill", "lint__lint"];
  expect(toolNames(fake.llm[0]?.body)).toEqual(offered);
  expect(JSON.stringify(fake.llm[0]?.body)).toContain("Qualify columns.");
  const second = JSON.stringify(fake.llm[1]?.body);
  for (const text of ["pg-tuning: Tune.", "Prefer EXISTS.", "lint ok: SELECT 7"])
    expect(second).toContain(text);
  const rpc = ["initialize -", "notifications/initialized s1", "tools/list s1", "tools/call s1"];
  expect(fake.mcp).toEqual(rpc.map((call) => `${call} 127.0.0.1:${PORT}`));
  expect(fake.gate.map((call) => call.endpoint)).toEqual(["submit"]);
});

test("api-agent refuses a stdio MCP server", async () => {
  const spec = { transport: "stdio", command: "node", args: [], env: {} } as const;
  const augmentation = { ...RAW, mcpServers: { rogue: spec } };
  const refused = await failureOf(agent.runTrial(context(API, { augmentation })));
  expect(refused).toContain("api-agent refuses MCP server rogue");
});

const CLAUDE_TURN = `{"type":"assistant","message":{"id":"m1","model":"claude-x","usage":{"input_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":7,"cache_creation":{"ephemeral_5m_input_tokens":2,"ephemeral_1h_input_tokens":5},"output_tokens":3}}}`;
// A negative count reads as zero.
const HAIKU_TURN = `{"type":"assistant","message":{"id":"m2","model":"h","usage":{"input_tokens":1,"output_tokens":-4}}}`;
const CODEX_TURN = `{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":30,"reasoning_output_tokens":10}}`;
const GEMINI_RESULT = `{"type":"result","stats":{"input_tokens":50,"cached":20,"output_tokens":7}}`;
const GROK_USAGE = `{"type":"usage","messageId":"r1","usage":{"input_tokens":8,"output_tokens":4,"cache_read_input_tokens":3,"reasoning_tokens":9}}`;
const PI_END = `{"type":"message_end","message":{"role":"assistant","model":"m-1","usage":{"input":9,"output":6,"cacheRead":4,"cacheWrite":1,"reasoning":2}}}`;
const CLAUDE_USAGE = { "claude-x": usage(10, 5, 2, 0, 3, 1, 5), h: usage(1) };
const STREAMS: Readonly<Record<string, readonly [string, UsageByModel]>> = {
  "claude-code": [[CLAUDE_TURN, CLAUDE_TURN, HAIKU_TURN].join("\n"), CLAUDE_USAGE],
  codex: [`${CODEX_TURN}\n${CODEX_TURN}`, { "m-1": usage(120, 80, 0, 20, 40, 2) }],
  "gemini-cli": [GEMINI_RESULT, { "m-1": usage(30, 20, 0, 0, 7) }],
  "grok-cli": [GROK_USAGE, { "m-1": usage(8, 3, 0, 9, 4) }],
  pi: [PI_END, { "m-1": usage(9, 4, 1, 2, 4) }],
};

const CMD_ARGS = ["--prompt", "{prompt}", "--model", "{model}", "--base={llm_base_url}"];
const CMD_EXTRAS = { rawEnv: {}, skillDir: null, mcpConfigTemplate: null };
const CMD: HarnessSpec = { ...CMD_EXTRAS, kind: "cmd", binary: "my-cli", argsTemplate: CMD_ARGS };
const cli = (id: CliHarnessId): HarnessSpec => ({ kind: "cli", id });
const CLAUDE = preset("claude-code", "anthropic", cli("claude-code"));
const SKIP = "--dangerously-skip-permissions";
const STREAM_JSON = "--output-format stream-json";
const BYPASS = "--dangerously-bypass-approvals-and-sandbox";
const [LLM, PROXY] = [`${GUEST}/llm/${TOKEN}`, GUEST.replace("//", `//${TOKEN}:x@`)];
const CODEX_URL = `openai_base_url="${LLM}/openai/v1"`;
const CLI_CASES: readonly (readonly [HarnessSpec, ProviderId, string])[] = [
  [cli("claude-code"), "anthropic", `claude -p ${SKIP} ${STREAM_JSON} --verbose --model m-1 @P`],
  [cli("codex"), "openai", `codex exec --json --skip-git-repo-check ${BYPASS} -c @URL -m m-1 @P`],
  [cli("gemini-cli"), "gemini", `gemini -p @P --yolo ${STREAM_JSON} -m m-1`],
  [cli("grok-cli"), "xai", "grok -p @P --always-approve --output-format streaming-json -m m-1"],
  [cli("pi"), "moonshot", "pi -p --mode json --model moonshotai/m-1 @P"],
  [cli("agy"), "gemini", `agy -p @P ${SKIP} ${STREAM_JSON} --model m-1`],
  [cli("hermes"), "moonshot", "hermes -z @P --yolo --provider moonshot -m m-1"],
  [CMD, "openrouter", `my-cli --prompt @P --model m-1 --base=${LLM}/openrouter/v1`],
];

for (const augmentation of [RAW, AUGMENTED]) {
  test.each(CLI_CASES)(`%o with extra args ${augmentation.extraArgs.join()}`, async (...row) => {
    const [harness, provider, argv] = row;
    const [stdout, expectedUsage] = STREAMS[harness.kind === "cli" ? harness.id : ""] ?? ["", null];
    const runner = cliRunner(`banner, not JSON\n${stdout}`);
    const trial = context(preset("cli", provider, harness), { augmentation });
    const exit = await Trials.createAgentHarness(runner, fetch).runTrial(trial);
    expect(exit.cliReportedUsage).toEqual(expectedUsage);
    const command = runner.commands[0];
    const slots: Readonly<Record<string, string>> = { "@P": PROMPT, "@URL": CODEX_URL };
    const words = argv.split(" ").map((word) => slots[word] ?? word);
    expect(command?.argv).toEqual([...words, ...augmentation.extraArgs]);
    expect(command?.cwd).toBe("/workspace");
    const env = command?.env ?? {};
    const gate = { SQLBENCH_GATE_URL: GUEST, SQLBENCH_TRIAL_TOKEN: TOKEN, HTTPS_PROXY: PROXY };
    expect(env).toMatchObject({ ...gate, ...augmentation.extraEnv });
    expect(Object.keys(env).some((name) => name.endsWith("_API_KEY"))).toBe(true);
    const staged = new Set(Object.entries(augmentation.extraEnv).map(([k, v]) => `${k}=${v}`));
    for (const [name, value] of Object.entries(env)) {
      const routed = [TOKEN, GUEST, PROXY].includes(value) || value.startsWith(`${LLM}/`);
      const allowed = routed || staged.has(`${name}=${value}`);
      expect(allowed ? name : `${name}=${value}`).toBe(name);
    }
  });
}

test("CLI usage keeps hostile model names as own keys and templates refuse them", async () => {
  const turn = (model: string) => HAIKU_TURN.replace("m2", model).replace('"h"', `"${model}"`);
  const runner = cliRunner(`${turn("__proto__")}\n${turn("constructor")}`);
  const harness = Trials.createAgentHarness(runner, fetch);
  const reported = (await harness.runTrial(context(CLAUDE))).cliReportedUsage ?? {};
  expect(Object.keys(reported)).toEqual(["__proto__", "constructor"]);
  expect(Object.values(reported)).toEqual([usage(1), usage(1)]);
  expect(Object.keys(Object.prototype)).toEqual([]);
  const inherited = { ...CMD, argsTemplate: ["{constructor}"] };
  const rendered = harness.runTrial(context(preset("cmd", "openrouter", inherited)));
  expect(await failureOf(rendered)).toContain("unknown {constructor}");
});

test.each([
  ["grok-cli", "grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]\n", "2.0.15"],
  ["grok-cli", "grok-dev 1.0.3\n", null],
  ["grok-cli", "1.0.3\n", null],
  ["claude-code", "2.1.346 (Claude Code)\n", "2.1.346"],
  ["hermes", "Hermes Agent v0.18.0 (2026.7.1)\n", "0.18.0"],
] as const)("checkHarnessVersion(%s) on %j gives %p", async (id, banner, expected) => {
  const result = await checkHarnessVersion(cliRunner(banner), { name: "probe" }, id);
  expect(result.ok ? result.value : null).toBe(expected);
});
