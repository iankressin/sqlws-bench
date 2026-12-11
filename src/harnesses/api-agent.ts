import path from "node:path";
import type * as T from "../types.ts";
import { connectMcp, decodeJson, isJsonList, isJsonObject } from "./mcp-client.ts";

const HOST_GATEWAY = "127.0.0.1";
const HOST_GATEWAY_ORIGIN = `http://${HOST_GATEWAY}`;
const GATEWAY_HOSTS: ReadonlySet<string> = new Set([HOST_GATEWAY, "host.docker.internal"]);
const LLM_REQUEST_TIMEOUT_MS = 300_000;
const GATE_REQUEST_TIMEOUT_MS = 60_000;
const MCP_CONNECT_TIMEOUT_MS = 30_000;
const MCP_TOOL_TIMEOUT_MS = 120_000;
const ANTHROPIC_MAX_OUTPUT_TOKENS = 16_384;
const MAX_TOOL_OUTPUT_CHARS = 65_536;
const MAX_TOOL_NAME_CHARS = 64;
const ANTHROPIC_VERSION = "2023-06-01";

type JsonObject = Readonly<Record<string, unknown>>;
type ApiAgentSpec = Extract<T.HarnessSpec, { readonly kind: "api-agent" }>;

interface ToolDef {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonObject;
}

interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: JsonObject | null;
}

interface ToolResult {
  readonly text: string;
  readonly isError: boolean;
  readonly stop: boolean;
}

type ToolOutput = ToolResult & { readonly call: ToolCall };

interface AgentTool {
  readonly def: ToolDef;
  readonly run: (args: JsonObject) => Promise<ToolResult>;
}

interface Reply {
  readonly items: readonly unknown[];
  readonly calls: readonly ToolCall[];
}

interface TurnRequest {
  readonly model: string;
  readonly system: string;
  readonly transcript: readonly unknown[];
  readonly tools: readonly ToolDef[];
}

interface Codec {
  readonly path: (model: string) => string;
  readonly auth: (token: string) => Readonly<Record<string, string>>;
  readonly opening: (prompt: string) => readonly unknown[];
  readonly body: (turn: TurnRequest) => unknown;
  readonly reply: (body: unknown) => Reply | null;
  readonly results: (outputs: readonly ToolOutput[]) => readonly unknown[];
}

interface RunState {
  readonly fetch: T.FetchFn;
  readonly deadline: AbortSignal;
}

const at = (value: unknown, key: string): unknown => (isJsonObject(value) ? value[key] : undefined);

function listAt(value: unknown, key: string): readonly unknown[] {
  const found = at(value, key);
  return isJsonList(found) ? found : [];
}

const asText = (value: unknown): string => (typeof value === "string" ? value : "");
const stringAt = (value: unknown, key: string): string => asText(at(value, key));

function jsonArgs(raw: unknown): JsonObject | null {
  if (isJsonObject(raw)) return raw;
  if (typeof raw !== "string") return null;
  const decoded = decodeJson(raw === "" ? "{}" : raw);
  return decoded.ok && isJsonObject(decoded.value) ? decoded.value : null;
}

function toolCall(id: unknown, name: unknown, args: unknown): ToolCall {
  return { id: asText(id), name: asText(name), args: jsonArgs(args) };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const userText = (prompt: string): readonly unknown[] => [{ role: "user", content: prompt }];

const CODECS: Readonly<Record<T.ApiStyle, Codec>> = {
  "anthropic-messages": {
    path: () => "/v1/messages",
    auth: (token) => ({ "x-api-key": token, "anthropic-version": ANTHROPIC_VERSION }),
    opening: userText,
    body: (t) => ({
      model: t.model,
      max_tokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
      system: t.system,
      messages: t.transcript,
      tools: t.tools.map((d) => ({
        name: d.name,
        description: d.description,
        input_schema: d.parameters,
      })),
    }),
    reply: (body) => {
      const content = at(body, "content");
      if (!isJsonList(content)) return null;
      const calls = content
        .filter((block) => at(block, "type") === "tool_use")
        .map((block) => toolCall(at(block, "id"), at(block, "name"), at(block, "input")));
      return { items: [{ role: "assistant", content }], calls };
    },
    results: (outputs) => [
      {
        role: "user",
        content: outputs.map((o) => ({
          type: "tool_result",
          tool_use_id: o.call.id,
          content: o.text,
          is_error: o.isError,
        })),
      },
    ],
  },
  "openai-chat": {
    path: () => "/v1/chat/completions",
    auth: bearer,
    opening: userText,
    body: (t) => ({
      model: t.model,
      messages: [{ role: "system", content: t.system }, ...t.transcript],
      tools: t.tools.map((d) => ({ type: "function", function: d })),
    }),
    reply: (body) => {
      const message = at(listAt(body, "choices")[0], "message");
      if (!isJsonObject(message)) return null;
      const calls = listAt(message, "tool_calls").map((call) => {
        const fn = at(call, "function");
        return toolCall(at(call, "id"), at(fn, "name"), at(fn, "arguments"));
      });
      return { items: [message], calls };
    },
    results: (outputs) =>
      outputs.map((o) => ({ role: "tool", tool_call_id: o.call.id, content: o.text })),
  },
  "openai-responses": {
    path: () => "/v1/responses",
    auth: bearer,
    opening: userText,
    body: (t) => ({
      model: t.model,
      instructions: t.system,
      input: t.transcript,
      tools: t.tools.map((d) => ({ type: "function", ...d })),
    }),
    reply: (body) => {
      const output = at(body, "output");
      if (!isJsonList(output)) return null;
      const calls = output
        .filter((item) => at(item, "type") === "function_call")
        .map((item) => toolCall(at(item, "call_id"), at(item, "name"), at(item, "arguments")));
      return { items: output, calls };
    },
    results: (outputs) =>
      outputs.map((o) => ({ type: "function_call_output", call_id: o.call.id, output: o.text })),
  },
  gemini: {
    path: (model) => `/v1beta/models/${model}:generateContent`,
    auth: (token) => ({ "x-goog-api-key": token }),
    opening: (prompt) => [{ role: "user", parts: [{ text: prompt }] }],
    body: (t) => ({
      systemInstruction: { parts: [{ text: t.system }] },
      contents: t.transcript,
      tools: [{ functionDeclarations: t.tools }],
    }),
    reply: (body) => {
      const content = at(listAt(body, "candidates")[0], "content");
      if (!isJsonObject(content)) return null;
      const calls = listAt(content, "parts")
        .map((part) => at(part, "functionCall"))
        .filter(isJsonObject)
        .map((call) => toolCall(call["id"], call["name"], call["args"] ?? {}));
      return { items: [content], calls };
    },
    results: (outputs) => [
      {
        role: "user",
        parts: outputs.map((o) => ({
          functionResponse: {
            ...(o.call.id === "" ? {} : { id: o.call.id }),
            name: o.call.name,
            response: o.isError ? { error: o.text } : { output: o.text },
          },
        })),
      },
    ],
  },
};

const SYSTEM_PROMPTS: Readonly<Record<T.AccessMode | "oneshot", string>> = {
  "live-db":
    "You are a SQL agent for a read-only PostgreSQL database. Explore it with run_sql, then call submit_sql exactly once with your final SELECT statement.",
  "schema-only":
    "You are a SQL agent for a PostgreSQL database you cannot query. run_sql returns the EXPLAIN plan of a query without running it. Call submit_sql exactly once with your final SELECT statement.",
  oneshot:
    "You are a SQL agent. Reply with exactly one submit_sql call that holds your final PostgreSQL SELECT statement.",
};

const SQL_PARAMETERS: JsonObject = {
  type: "object",
  properties: { sql: { type: "string", description: "One PostgreSQL SELECT statement." } },
  required: ["sql"],
};
const NAME_PARAMETERS: JsonObject = {
  type: "object",
  properties: { name: { type: "string" } },
  required: ["name"],
};
const NO_PARAMETERS: JsonObject = { type: "object", properties: {} };

const done = (text: string): ToolResult => ({ text, isError: false, stop: false });
const failure = (text: string): ToolResult => ({ text, isError: true, stop: false });

type GateEndpoint = "query" | "explain" | "submit";

function renderGateValue(endpoint: GateEndpoint, value: unknown): ToolResult {
  switch (endpoint) {
    case "query":
      return done(JSON.stringify(value));
    case "explain":
      return done(stringAt(value, "planSummary"));
    case "submit":
      return { text: "Submitted. The trial is now sealed.", isError: false, stop: true };
  }
}

interface JsonPost {
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly payload: unknown;
  readonly timeoutMs: number;
}

async function postJson(ctx: T.TrialContext, run: RunState, post: JsonPost) {
  const url = `${HOST_GATEWAY_ORIGIN}:${ctx.gatewayPort}/${post.path}`;
  const headers = { "content-type": "application/json", ...post.headers };
  const signal = AbortSignal.any([run.deadline, AbortSignal.timeout(post.timeoutMs)]);
  const body = JSON.stringify(post.payload);
  const response = await run.fetch(new Request(url, { method: "POST", headers, body, signal }));
  const decoded = decodeJson(await response.text());
  return { response, body: decoded.ok ? decoded.value : null };
}

async function callGate(ctx: T.TrialContext, run: RunState, endpoint: GateEndpoint, sql: string) {
  const path = `db/${ctx.token}/${endpoint}`;
  const post = { path, headers: {}, payload: { sql }, timeoutMs: GATE_REQUEST_TIMEOUT_MS };
  const { response, body } = await postJson(ctx, run, post);
  if (at(body, "ok") === true) return renderGateValue(endpoint, at(body, "value"));
  const code = stringAt(at(body, "error"), "code");
  if (code === "")
    throw new Error(`gate ${endpoint} replied HTTP ${response.status} with no GateResponse`);
  const text = `${code}: ${stringAt(at(body, "error"), "message")}`;
  return { text, isError: true, stop: code === "trial_sealed" || code === "unknown_trial" };
}

function tool(name: string, description: string, parameters: JsonObject, run: AgentTool["run"]) {
  return { def: { name, description, parameters }, run };
}

function sqlTool(name: string, description: string, run: (sql: string) => Promise<ToolResult>) {
  return tool(name, description, SQL_PARAMETERS, async (args) => {
    const sql = args["sql"];
    return typeof sql === "string" ? run(sql) : failure("expected a string argument sql");
  });
}

async function skillTools(dirs: readonly string[]): Promise<readonly AgentTool[]> {
  if (dirs.length === 0) return [];
  const skills = new Map<string, string>();
  for (const dir of dirs)
    skills.set(path.basename(dir), await Bun.file(path.join(dir, "SKILL.md")).text());
  const summary = [...skills]
    .map(([name, body]) => `${name}: ${/^description:\s*(.+)$/m.exec(body)?.[1] ?? ""}`)
    .join("\n");
  const read: AgentTool["run"] = (args) => {
    const body = skills.get(asText(args["name"]));
    return Promise.resolve(body === undefined ? failure("unknown skill") : done(body));
  };
  return [
    tool("list_skills", "List available skills.", NO_PARAMETERS, () =>
      Promise.resolve(done(summary)),
    ),
    tool("read_skill", "Read a skill's SKILL.md by name.", NAME_PARAMETERS, read),
  ];
}

const toolName = (server: string, tool: string): string =>
  `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_TOOL_NAME_CHARS);

function gatewayUrl(spec: T.McpServerSpec, gatewayPort: number, token: T.TrialToken) {
  const url = spec.transport === "http" ? URL.parse(spec.url) : null;
  if (url === null || url.protocol !== "http:" || !GATEWAY_HOSTS.has(url.hostname)) return null;
  const onGateway = url.port === String(gatewayPort) && url.pathname.startsWith(`/mcp/${token}/`);
  return onGateway ? url : null;
}

// The api-agent runs on the host, so a stdio or off-gateway MCP server would get host file
// access and unmetered egress. Only gateway routes are bridged, rewritten to the host origin.
export function bridgeMcpServers(
  servers: T.MaterializedAugmentation["mcpServers"],
  gatewayPort: number,
  token: T.TrialToken,
): ReadonlyMap<string, string> {
  const urls = new Map<string, string>();
  for (const [server, spec] of Object.entries(servers)) {
    const url = gatewayUrl(spec, gatewayPort, token);
    if (url === null) {
      const allowed = `http URLs under /mcp/<token>/ on gateway port ${gatewayPort}`;
      throw new Error(`api-agent refuses MCP server ${server}: it bridges only ${allowed}`);
    }
    url.hostname = HOST_GATEWAY;
    urls.set(server, url.href);
  }
  return urls;
}

async function mcpTools(ctx: T.TrialContext, run: RunState) {
  const tools: AgentTool[] = [];
  const { mcpServers } = ctx.augmentation;
  for (const [server, url] of bridgeMcpServers(mcpServers, ctx.gatewayPort, ctx.token)) {
    const connected = await connectMcp(url, run.fetch, MCP_CONNECT_TIMEOUT_MS);
    if (!connected.ok) throw new Error(`MCP server ${server}: ${connected.error}`);
    const session = connected.value;
    for (const remote of session.tools) {
      const call: AgentTool["run"] = async (args) => {
        const result = await session.callTool(remote.name, args, MCP_TOOL_TIMEOUT_MS);
        return result.ok ? done(result.value) : failure(result.error);
      };
      tools.push(tool(toolName(server, remote.name), remote.description, remote.inputSchema, call));
    }
  }
  return tools;
}

const EXPLORE: Readonly<Record<T.AccessMode, { endpoint: GateEndpoint; description: string }>> = {
  "live-db": { endpoint: "query", description: "Run a read-only exploratory query." },
  "schema-only": { endpoint: "explain", description: "Return the EXPLAIN plan of a query." },
};
const SUBMIT_DESCRIPTION = "Submit your final answer. Only the first valid submission counts.";

async function buildTools(ctx: T.TrialContext, oneshot: boolean, run: RunState) {
  const submit = sqlTool("submit_sql", SUBMIT_DESCRIPTION, (sql) =>
    callGate(ctx, run, "submit", sql),
  );
  if (oneshot) return [submit];
  const { endpoint, description } = EXPLORE[ctx.accessMode];
  const explore = sqlTool("run_sql", description, (sql) => callGate(ctx, run, endpoint, sql));
  const skills = await skillTools(ctx.augmentation.skillDirs);
  return [explore, submit, ...skills, ...(await mcpTools(ctx, run))];
}

async function runCall(tools: ReadonlyMap<string, AgentTool>, call: ToolCall): Promise<ToolOutput> {
  const tool = tools.get(call.name);
  let result = failure(`unknown tool ${call.name}`);
  if (tool !== undefined) {
    result =
      call.args === null ? failure("arguments were not a JSON object") : await tool.run(call.args);
  }
  return { ...result, call, text: result.text.slice(0, MAX_TOOL_OUTPUT_CHARS) };
}

async function callLlm(ctx: T.TrialContext, codec: Codec, turn: TurnRequest, run: RunState) {
  const path = `llm/${ctx.token}/${ctx.preset.provider}${codec.path(turn.model)}`;
  const headers = codec.auth(ctx.token);
  const post = { path, headers, payload: codec.body(turn), timeoutMs: LLM_REQUEST_TIMEOUT_MS };
  const { response, body } = await postJson(ctx, run, post);
  return response.ok && body !== null ? codec.reply(body) : null;
}

const EXITED_OK: T.ExecOutcome = { kind: "exited", exitCode: 0 };
const EXITED_FAILED: T.ExecOutcome = { kind: "exited", exitCode: 1 };

async function converse(ctx: T.TrialContext, spec: ApiAgentSpec, run: RunState) {
  const codec = CODECS[spec.apiStyle];
  const oneshot = spec.maxTurns === 1;
  const tools = await buildTools(ctx, oneshot, run);
  const byName = new Map(tools.map((tool) => [tool.def.name, tool]));
  const base = SYSTEM_PROMPTS[oneshot ? "oneshot" : ctx.accessMode];
  const system = [base, ctx.augmentation.instructions].filter((part) => part !== null).join("\n\n");
  const transcript: unknown[] = [...codec.opening(ctx.prompt)];
  const defs = tools.map((tool) => tool.def);
  for (let turn = 0; turn < spec.maxTurns; turn += 1) {
    const turnRequest = { model: ctx.preset.model, system, transcript, tools: defs };
    const reply = await callLlm(ctx, codec, turnRequest, run);
    if (reply === null) return EXITED_FAILED;
    if (reply.calls.length === 0) return EXITED_OK;
    const outputs: ToolOutput[] = [];
    for (const call of reply.calls) outputs.push(await runCall(byName, call));
    transcript.push(...reply.items, ...codec.results(outputs));
    if (outputs.some((output) => output.stop)) return EXITED_OK;
  }
  return EXITED_OK;
}

export function createApiAgent(fetch: T.FetchFn): T.AgentHarness {
  return {
    async runTrial(ctx) {
      const spec = ctx.preset.harness;
      if (spec.kind !== "api-agent") throw new Error(`api-agent cannot run a ${spec.kind} preset`);
      const deadline = AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.timeoutMs)]);
      try {
        return { outcome: await converse(ctx, spec, { fetch, deadline }), cliReportedUsage: null };
      } catch (error) {
        if (ctx.signal.aborted) return { outcome: { kind: "aborted" }, cliReportedUsage: null };
        if (deadline.aborted) return { outcome: { kind: "timed_out" }, cliReportedUsage: null };
        throw error;
      }
    },
  };
}
