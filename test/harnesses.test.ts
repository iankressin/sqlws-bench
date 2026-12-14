import { afterAll, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AUDIT_RULE } from "../src/harnesses/api-agent.ts";
import { checkHarnessVersion } from "../src/harnesses/cli-presets.ts";
import * as Mcp from "../src/harnesses/mcp-client.ts";
import * as Trials from "../src/harnesses/trial-runner.ts";
import type * as T from "../src/types.ts";
import { isDbId, isRunId, isTaskId, isTrialToken } from "../src/types.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const at = (value: unknown, key: string) => (Mcp.isJsonObject(value) ? value[key] : undefined);
const toolNames = (body: unknown) =>
  [at(body, "tools")].flat().map((tool) => at(tool, "name") ?? at(at(tool, "function"), "name"));
const failureOf = (run: Promise<unknown>) => run.then(() => "resolved", String);

function usage(...counts: readonly number[]): T.ModelTokenUsage {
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
const RUN = brand(isRunId, "run-1");
const PROMPT = "Solve the SQL task in /workspace/TASK.md.";
const DDL = "CREATE TABLE orders (id int);";
const IDS = { id: brand(isTaskId, "t1"), dbId: brand(isDbId, "shop") };
const KIND = { track: "functional", dialect: "postgres", difficulty: "simple" } as const;
const GRADING = { goldSql: ["SELECT 7"], baselineSql: null, efficiencyEligible: false } as const;
const ORIGIN = { profiles: ["smoke"], source: { repo: "r", path: "p", id: "1" } } as const;
const PROSE = { question: "How many orders?", evidence: null, featureTags: [] };
const TASK: T.TaskSpec = { ...IDS, ...KIND, ...GRADING, ...ORIGIN, ...PROSE };
const NONE = { extraArgs: [], extraEnv: {}, skillDirs: [], mcpServers: {}, instructions: null };
const RAW: T.MaterializedAugmentation = { ...NONE, files: [], profile: "raw", digestSha256: "" };
const AUGMENTED = { ...RAW, extraArgs: ["--strict-mcp-config"], extraEnv: { HOME: "/tmp/clean" } };
const NO_EXTRAS = { skills: [], mcpServers: {}, plugins: {}, extraBinaries: [] };
const PROFILE = { ...NO_EXTRAS, name: "raw", description: "", instructionsFile: null };

function preset(name: string, provider: T.ProviderId, harness: T.HarnessSpec): T.AgentPreset {
  return { name, provider, model: "m-1", allowedModels: ["m-1"], harness };
}

function context(agent: T.AgentPreset, extra: Partial<T.TrialContext> = {}): T.TrialContext {
  const trial = { token: TOKEN, prompt: PROMPT, accessMode: "live-db", augmentation: RAW } as const;
  const where = { sandbox: { name: "s" }, gatewayPort: PORT, timeoutMs: 9_000 };
  return { ...trial, ...where, preset: agent, signal: new AbortController().signal, ...extra };
}

function cliRunner(stdout = ""): T.SandboxRunner & { readonly commands: T.SandboxCommand[] } {
  const commands: T.SandboxCommand[] = [];
  const bytes = new TextEncoder().encode(stdout);
  const exec: T.SandboxRunner["exec"] = (_sandbox, command) => {
    commands.push(command);
    for (let i = 0; i < bytes.length; i += 7) command.stdout(bytes.subarray(i, i + 7));
    return Promise.resolve({ kind: "exited", exitCode: 0 });
  };
  const create = (spec: T.SandboxSpec) => Promise.resolve({ name: spec.name });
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

test("api-agent refuses a stdio MCP server before the trial registers", async () => {
  const spec = { transport: "stdio", command: "node", args: [], env: {} } as const;
  const augmentation = { ...RAW, mcpServers: { rogue: spec } };
  const refused = await failureOf(agent.runTrial(context(API, { augmentation })));
  expect(refused).toContain("api-agent refuses MCP server rogue");
  const fixture = lifecycle();
  const ports = { ...fixture.ports, materialize: () => Promise.resolve(augmentation) };
  const failure = await failureOf(Trials.runTrials([{ ...JOB, preset: API }], ports, SETTINGS));
  expect([failure, ...fixture.log]).toEqual(["AggregateError: 1 of 1 trials failed"]);
});

const CLAUDE_TURN = `{"type":"assistant","message":{"id":"m1","model":"claude-x","usage":{"input_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":7,"cache_creation":{"ephemeral_5m_input_tokens":2,"ephemeral_1h_input_tokens":5},"output_tokens":3}}}`;
const HAIKU_TURN = `{"type":"assistant","message":{"id":"m2","model":"h","usage":{"input_tokens":1}}}`;
const CODEX_TURN = `{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":30,"reasoning_output_tokens":10}}`;
const GEMINI_RESULT = `{"type":"result","stats":{"input_tokens":50,"cached":20,"output_tokens":7}}`;
const GROK_USAGE = `{"type":"usage","messageId":"r1","usage":{"input_tokens":8,"output_tokens":4,"cache_read_input_tokens":3,"reasoning_tokens":9}}`;
const PI_END = `{"type":"message_end","message":{"role":"assistant","model":"m-1","usage":{"input":9,"output":6,"cacheRead":4,"cacheWrite":1,"reasoning":2}}}`;
const CLAUDE_USAGE = { "claude-x": usage(10, 5, 2, 0, 3, 1, 5), h: usage(1) };
const STREAMS: Readonly<Record<string, readonly [string, T.UsageByModel]>> = {
  "claude-code": [[CLAUDE_TURN, CLAUDE_TURN, HAIKU_TURN].join("\n"), CLAUDE_USAGE],
  codex: [`${CODEX_TURN}\n${CODEX_TURN}`, { "m-1": usage(120, 80, 0, 20, 40, 2) }],
  "gemini-cli": [GEMINI_RESULT, { "m-1": usage(30, 20, 0, 0, 7) }],
  "grok-cli": [GROK_USAGE, { "m-1": usage(8, 3, 0, 9, 4) }],
  pi: [PI_END, { "m-1": usage(9, 4, 1, 2, 4) }],
};

const CMD_ARGS = ["--prompt", "{prompt}", "--model", "{model}", "--base={llm_base_url}"];
const CMD_EXTRAS = { rawEnv: {}, skillDir: null, mcpConfigTemplate: null };
const CMD: T.HarnessSpec = { ...CMD_EXTRAS, kind: "cmd", binary: "my-cli", argsTemplate: CMD_ARGS };
const cli = (id: T.CliHarnessId): T.HarnessSpec => ({ kind: "cli", id });
const SKIP = "--dangerously-skip-permissions";
const STREAM_JSON = "--output-format stream-json";
const BYPASS = "--dangerously-bypass-approvals-and-sandbox";
const [LLM, PROXY] = [`${GUEST}/llm/${TOKEN}`, GUEST.replace("//", `//${TOKEN}:x@`)];
const CODEX_URL = `openai_base_url="${LLM}/openai/v1"`;
const CLI_CASES: readonly (readonly [T.HarnessSpec, T.ProviderId, string])[] = [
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

const EXIT: T.HarnessExitInfo = { outcome: { kind: "timed_out" }, cliReportedUsage: CLAUDE_USAGE };
const REJECTED = { code: "sql_rejected", message: "writes are not allowed" } as const;
const CALL = { offsetMs: 9, endpoint: "submit", sql: "DELETE", execMs: 0, rowCount: null } as const;
const TIMINGS = { ttfsMs: null, ttfqMs: 30, llmNetworkMs: 20, dbExecMs: 1 };
const LEDGER: T.TrialLedger = {
  ...TIMINGS,
  usageByModel: { "m-1": usage(12, 0, 0, 0, 4) },
  trajectory: [{ ...CALL, error: REJECTED }],
  submission: { kind: "answer_file", sql: "SELECT 7" },
  taintReasons: [{ kind: "blocked_egress", detail: "api.x.ai:443" }],
};
const COST = { kind: "unpriced", models: ["m-1"] } as const;

function lifecycle(onRun: (ctx: T.TrialContext) => Promise<void> = () => Bun.sleep(2)) {
  const log: string[] = [];
  const contexts: T.TrialContext[] = [];
  const staged: (readonly T.StagedFile[])[] = [];
  const live = { now: 0, peak: 0, seal: (): void => undefined, tokens: new Set<string>() };
  const note = <V>(entry: string, value: V): Promise<V> => {
    log.push(entry);
    return Promise.resolve(value);
  };
  const sandbox: T.SandboxRunner = {
    create: (spec) => {
      live.now += 1;
      live.peak = Math.max(live.peak, live.now);
      return note(`create ${spec.template}`, { name: spec.name });
    },
    copyIn: (_sandbox, files) => note("copyIn", void staged.push(files)),
    exec: () => Promise.reject(new Error("the fake harness never execs")),
    extractFile: (_sandbox, guestPath) => note(`extract ${guestPath}`, "SELECT 7"),
    destroy: () => note("destroy", void (live.now -= 1)),
  };
  const settings = { kind: "inline", guestPath: "/tmp/clean/.claude.json", content: "{}" } as const;
  const ports: Trials.TrialPorts = {
    sandbox,
    materialize: (r) => note(`materialize ${r.profile.name}`, { ...RAW, files: [settings] }),
    gateway: {
      registerTrial: (registration, onSealed) => {
        log.push(`register ${registration.dbId} ${registration.accessMode}`);
        live.tokens.add(registration.token);
        live.seal = onSealed;
      },
      finalizeTrial: (token, x) => {
        live.tokens.delete(token);
        return note(`finalize ${x.answerFileSql} ${x.exitedAtNs}`, LEDGER);
      },
    },
    harness: {
      runTrial: async (ctx) => {
        contexts.push(ctx);
        await onRun(ctx);
        return note("run", EXIT);
      },
    },
    clock: { nowNs: () => 42n },
    costOf: () => COST,
    append: (record) => note(`append ${record.exit.outcome.kind}`, undefined),
  };
  return { ports, log, contexts, staged, live };
}

const LIMITS = { gatewayPort: 4100, trialTimeoutMs: 1_000, queryBudget: 25, maxConcurrency: 2 };
const SCOPE = { runId: RUN, accessMode: "live-db", statsProvenance: "wire_verified" } as const;
const SANDBOX = { sandboxTemplate: "agents:v1", completed: [], signal: AbortSignal.any([]) };
const SETTINGS: Trials.TrialSettings = { ...LIMITS, ...SCOPE, ...SANDBOX };
const SERIAL = { ...SETTINGS, maxConcurrency: 1 };
const CLAUDE = preset("claude-code", "anthropic", cli("claude-code"));
const JOB: Trials.TrialJob = { task: TASK, preset: CLAUDE, profile: PROFILE, ddl: DDL };
const jobFor = (id: string) => ({ ...JOB, task: { ...TASK, id: brand(isTaskId, id) } });
const STAGED = "create agents:v1,materialize raw,copyIn,register shop live-db";
const FINISHED = "extract /workspace/answer.sql,finalize SELECT 7 42,append timed_out,destroy";

test("runTrials stages before the clock starts and destroys after recording", async () => {
  const fixture = lifecycle((ctx) => {
    fixture.live.seal();
    expect(ctx.signal.aborted).toBe(true);
    return Promise.resolve();
  });
  const records = await Trials.runTrials([JOB], fixture.ports, SETTINGS);
  expect(fixture.log.join()).toBe(`${STAGED},run,${FINISHED}`);
  const staged = fixture.staged[0]?.map((file) => file.guestPath);
  expect(staged).toEqual(["/workspace/TASK.md", "/tmp/clean/.claude.json"]);
  const key = { runId: RUN, taskId: TASK.id, agent: "claude-code", augmentation: "raw" };
  const startedAtIso = records[0]?.startedAtIso ?? "";
  const outcome = { startedAtIso, exit: EXIT, ledger: LEDGER, cost: COST };
  expect(records).toEqual([{ ...key, ...outcome, statsProvenance: "wire_verified" }]);
});

test("api-agent trials never touch a sandbox and only oneshot or schema-only get DDL", async () => {
  const oneshotHarness = { kind: "api-agent", apiStyle: "gemini", maxTurns: 1 } as const;
  const oneshot = { ...JOB, preset: preset("oneshot", "gemini", oneshotHarness) };
  const live = lifecycle();
  await Trials.runTrials([oneshot, jobFor("t2")], live.ports, SERIAL);
  const inProcess = "materialize raw,register shop live-db,run,finalize null 42,append timed_out";
  expect(live.log.join()).toBe(`${inProcess},${STAGED},run,${FINISHED}`);
  expect(live.contexts.map((ctx) => ctx.prompt.includes(DDL))).toEqual([true, false]);
  expect(live.contexts[1]?.prompt).toContain("/workspace/TASK.md");
  expect(live.contexts[1]?.prompt).toContain(AUDIT_RULE);
  const schemaOnly = lifecycle();
  await Trials.runTrials([JOB], schemaOnly.ports, { ...SETTINGS, accessMode: "schema-only" });
  const taskFile = schemaOnly.staged[0]?.[0];
  expect(taskFile?.kind === "inline" ? taskFile.content : "").toContain(DDL);
});

test("a harness that throws is finalized, recorded as aborted and destroyed", async () => {
  const fixture = lifecycle((ctx) =>
    ctx.preset.name === "broken" ? Promise.reject(new Error("boom")) : Bun.sleep(2),
  );
  const broken = { ...JOB, preset: { ...CLAUDE, name: "broken" } };
  const failure = await failureOf(Trials.runTrials([broken, jobFor("t2")], fixture.ports, SERIAL));
  expect(failure).toBe("AggregateError: 1 of 2 trials failed");
  const aborted = FINISHED.replace("timed_out", "aborted");
  expect(fixture.log.join()).toBe(`${STAGED},${aborted},${STAGED},run,${FINISHED}`);
  expect(fixture.live.tokens).toEqual(new Set());
});

test("trials.jsonl round-trips, resumes the rest within maxConcurrency, rejects forgery", async () => {
  const file = path.join(tmp, "trials.jsonl");
  const first = lifecycle();
  const ports = { ...first.ports, append: Trials.createTrialAppender(file) };
  const records = await Trials.runTrials([JOB, jobFor("t2")], ports, SERIAL);
  const stored = await Trials.readTrialRecords(file);
  expect(stored).toEqual([...records]);
  const resumed = lifecycle();
  const jobs = [JOB, ...["t2", "t3", "t4", "t5"].map(jobFor)];
  await Trials.runTrials(jobs, resumed.ports, { ...SETTINGS, completed: stored });
  expect(resumed.contexts).toHaveLength(3);
  expect(resumed.live).toMatchObject({ peak: SETTINGS.maxConcurrency, now: 0 });
  expect(await Trials.readTrialRecords(path.join(tmp, "absent.jsonl"))).toEqual([]);
  await appendFile(file, `${JSON.stringify({ ...records[0], statsProvenance: "forged" })}\n`);
  const forged = await failureOf(Trials.readTrialRecords(file));
  expect(forged).toContain(`${file}:3.statsProvenance: expected one of`);
});
