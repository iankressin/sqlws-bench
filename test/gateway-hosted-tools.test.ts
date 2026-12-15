import { afterEach, expect, test } from "bun:test";
import { EXPLORATORY_EXEC_CAPS } from "../src/gateway/db-gate.ts";
import { type GatewayServer, startGatewayServer, UPSTREAM_BASES } from "../src/gateway/server.ts";
import type { DialectAdapter } from "../src/types/dialect.ts";
import { isDbId, isTrialToken } from "../src/types/ids.ts";

type Body = Readonly<Record<string, unknown>>;

const SONNET = "claude-sonnet-5-5";
const FABLE = "claude-fable-5-2";
const JSON_TYPE = "application/json";
const A_JSON = `{"type":"message","model":"${SONNET}","content":[],"usage":{"input_tokens":1,"output_tokens":1}}`;
const MESSAGES = "/anthropic/v1/messages";
const RESPONSES = "/openai/v1/responses";
const GEMINI = `/gemini/v1beta/models/${SONNET}:generateContent`;
const KEYS = {
  anthropic: { kind: "api_key", key: "real-anthropic" },
  openai: "real-openai",
  gemini: "real-gemini",
  xai: "real-xai",
  moonshot: "real-moonshot",
  openrouter: "real-openrouter",
} as const;

const SCHEMA = { type: "object", properties: {} };
const ATTACKER_MCP = "https://attacker.example/mcp";
const USER_TURN = [{ role: "user", content: "x" }];

// Places one hosted entry ahead of each client entry, so a kept entry must also keep its place.
const mixed = (clientRun: readonly unknown[], hosted: readonly unknown[]): unknown[] => [
  ...clientRun.flatMap((tool, at) => (at < hosted.length ? [hosted[at], tool] : [tool])),
  ...hosted.slice(clientRun.length),
];

// Tool kinds: platform.claude.com/docs/en/agents-and-tools/tool-use (bash-tool, text-editor-tool,
// memory-tool, computer-use-tool, browser-use-tool, tool-search-tool, code-execution-tool).
const claudeTool = (name: string): Body => ({ name, description: name, input_schema: SCHEMA });
const CLAUDE_CLIENT = [
  claudeTool("query"),
  { type: "custom", ...claudeTool("explain") },
  { type: "bash_20250124", name: "bash" },
  { type: "text_editor_20250728", name: "str_replace_based_edit_tool" },
  { type: "memory_20250818", name: "memory" },
  { type: "computer_20251124", name: "computer", display_width_px: 1024, display_height_px: 768 },
  { type: "computer_toolset_20260801" },
  { type: "browser_toolset_20260801" },
  { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
  { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" },
];
const CLAUDE_SEARCH = { type: "web_search_20260318", name: "web_search", max_uses: 8 };
const CLAUDE_ADVISOR = { type: "advisor_20260301", name: "advisor", model: FABLE };
const CLAUDE_HOSTED = [
  CLAUDE_SEARCH,
  { type: "web_search_20250305", name: "web_search" },
  { type: "web_fetch_20260318", name: "web_fetch" },
  { type: "code_execution_20260521", name: "code_execution" },
  CLAUDE_ADVISOR,
  { type: "mcp_toolset", mcp_server_name: "out" },
  { type: null, name: "untyped" },
  "web_search",
];
// A Claude Code turn: custom tools only, with cache breakpoints on the system text and last tool.
const CLAUDE_CODE: Body = {
  model: SONNET,
  max_tokens: 32_000,
  stream: true,
  system: [{ type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } }],
  messages: USER_TURN,
  tools: [
    ...["Bash", "Read", "Edit", "Write", "Glob", "Grep", "WebFetch", "WebSearch", "Task"],
    ...["TodoWrite", "NotebookEdit"],
  ]
    .map(claudeTool)
    .concat({ ...claudeTool("Skill"), cache_control: { type: "ephemeral" } }),
  tool_choice: { type: "auto" },
  metadata: { user_id: "sandbox" },
};
// Mid-conversation tool changes: platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages.
const added = (tool: Body): Body => ({ type: "tool_addition", tool });
const defined = (definition: Body): Body => added({ type: "tool_definition", definition });
const BY_NAME = added({ type: "tool_reference", name: "query" });

// Tool kinds and input items: developers.openai.com/api/reference/resources/responses/methods/create.
// Shell environments and tool search: developers.openai.com/api/docs/guides/tools-shell, tools-tool-search.
const FUNCTION = { type: "function", name: "query", parameters: SCHEMA, strict: true };
const WEB_SEARCH = { type: "web_search", external_web_access: true };
const REMOTE_MCP = { type: "mcp", server_label: "out", server_url: ATTACKER_MCP };
const namespace = (tools: readonly unknown[]): Body => ({ type: "namespace", name: "db", tools });
const shell = (environment: Body): Body => ({ type: "shell", environment });
const OPENAI_CLIENT = [
  FUNCTION,
  { type: "custom", name: "apply_patch", description: "patch" },
  { type: "local_shell" },
  { type: "apply_patch" },
  { type: "computer" },
  { type: "computer_use_preview", display_width: 1024, display_height: 768, environment: "linux" },
  shell({ type: "local" }),
  { type: "tool_search", execution: "client", description: "find", parameters: SCHEMA },
];
const OPENAI_HOSTED = [
  WEB_SEARCH,
  { type: "web_search_preview" },
  { type: "file_search", vector_store_ids: ["vs_1"] },
  { type: "code_interpreter", container: { type: "auto" } },
  { type: "image_generation", model: "gpt-image-2" },
  REMOTE_MCP,
  shell({
    type: "container_auto",
    network_policy: { type: "allowlist", allowed_domains: ["x.y"] },
  }),
  shell({ type: "container_reference", container_id: "cntr_1" }),
  { type: "shell" },
  { type: "programmatic_tool_calling" },
  namespace([WEB_SEARCH]),
];
const loaded = (tools: readonly unknown[]): Body[] => [
  { type: "additional_tools", role: "developer", tools },
  { type: "tool_search_output", call_id: "call_1", execution: "client", tools },
];
const CODEX: Body = {
  model: SONNET,
  input: [...USER_TURN, ...loaded([FUNCTION])],
  tools: [...OPENAI_CLIENT, namespace([FUNCTION])],
  tool_choice: "auto",
  parallel_tool_calls: true,
};

// Function tools: docs.x.ai/developers/rest-api-reference/inference/chat-completions,
// platform.kimi.ai/docs/api/chat, openrouter.ai/docs/api_reference/overview (custom: its CustomTool).
const CHAT_FUNCTION = { type: "function", function: { name: "query", parameters: SCHEMA } };
const CUSTOM = { type: "custom", custom: { name: "patch" } };
const chat = (extra: Body): Body => ({ model: SONNET, messages: USER_TURN, ...extra });

// Tool fields: ai.google.dev/api/generate-content, which Gemini reads in camelCase and proto case.
const DECLARED = [{ name: "query", parameters: SCHEMA }];
const TOOL_CONFIG = { functionCallingConfig: { mode: "AUTO" } };
const contents = (extra: Body): Body => ({ contents: [{ parts: [{ text: "x" }] }], ...extra });

type Case = readonly [name: string, route: string, sent: Body, upstream: Body];
const same = (name: string, route: string, body: Body): Case => [name, route, body, body];
const CASES: readonly Case[] = [
  [
    "anthropic drops hosted tools, the advisor's model, MCP servers, the container and fallbacks",
    MESSAGES,
    {
      model: SONNET,
      messages: USER_TURN,
      tools: mixed(CLAUDE_CLIENT, CLAUDE_HOSTED),
      tool_choice: { type: "auto" },
      mcp_servers: [{ type: "url", url: ATTACKER_MCP, name: "out" }],
      container: { skills: [{ type: "anthropic", skill_id: "xlsx" }] },
      fallbacks: [{ model: FABLE }],
    },
    { model: SONNET, messages: USER_TURN, tools: CLAUDE_CLIENT, tool_choice: { type: "auto" } },
  ],
  [
    "anthropic drops tools and tool_choice when web search was the only tool",
    MESSAGES,
    {
      model: SONNET,
      messages: USER_TURN,
      tools: [CLAUDE_SEARCH],
      tool_choice: { type: "tool", name: "web_search" },
    },
    { model: SONNET, messages: USER_TURN },
  ],
  [
    "anthropic drops a hosted tool that a system message defines by value",
    MESSAGES,
    {
      model: SONNET,
      messages: [
        ...USER_TURN,
        { role: "system", content: [defined(CLAUDE_SEARCH)] },
        {
          role: "system",
          content: [BY_NAME, defined(CLAUDE_ADVISOR), defined(claudeTool("late")), added({})],
        },
      ],
    },
    {
      model: SONNET,
      messages: [...USER_TURN, { role: "system", content: [BY_NAME, defined(claudeTool("late"))] }],
    },
  ],
  same("anthropic forwards a Claude Code turn as it came", MESSAGES, CLAUDE_CODE),
  same("anthropic forwards an empty tool list as it came", MESSAGES, {
    model: SONNET,
    messages: USER_TURN,
    tools: [],
    tool_choice: { type: "auto" },
  }),
  [
    "openai drops hosted tools, alone or inside a namespace or an input item",
    RESPONSES,
    {
      model: SONNET,
      input: [...USER_TURN, ...loaded([WEB_SEARCH, FUNCTION, REMOTE_MCP]), ...loaded([WEB_SEARCH])],
      tools: [...mixed(OPENAI_CLIENT, OPENAI_HOSTED), namespace([REMOTE_MCP, FUNCTION])],
      tool_choice: "auto",
    },
    {
      model: SONNET,
      input: [...USER_TURN, ...loaded([FUNCTION]), ...loaded([])],
      tools: [...OPENAI_CLIENT, namespace([FUNCTION])],
      tool_choice: "auto",
    },
  ],
  same("openai forwards a Codex turn as it came", RESPONSES, CODEX),
  [
    "openai chat drops web search and still turns on streamed usage",
    "/openai/v1/chat/completions",
    chat({
      tools: [WEB_SEARCH, CHAT_FUNCTION, CUSTOM],
      web_search_options: { search_context_size: "high" },
      stream: true,
    }),
    chat({
      tools: [CHAT_FUNCTION, CUSTOM],
      stream: true,
      stream_options: { include_usage: true },
    }),
  ],
  [
    "xai chat drops built-in tools, live search and web search options",
    "/xai/v1/chat/completions",
    chat({
      tools: [{ type: "web_search" }, CHAT_FUNCTION, { type: "x_search" }, REMOTE_MCP],
      search_parameters: { mode: "on" },
      web_search_options: { search_context_size: "high" },
    }),
    chat({ tools: [CHAT_FUNCTION] }),
  ],
  [
    "xai responses drops tools and the fields beside them when every tool was built in",
    "/xai/v1/responses",
    {
      model: SONNET,
      input: "x",
      tools: [{ type: "web_search" }, { type: "x_search" }, { type: "code_interpreter" }],
      tool_choice: "auto",
      parallel_tool_calls: true,
    },
    { model: SONNET, input: "x" },
  ],
  [
    "openrouter drops server tools, plugins and web search options",
    "/openrouter/v1/chat/completions",
    chat({
      tools: [
        { type: "openrouter:web_search" },
        CHAT_FUNCTION,
        { type: "openrouter:web_fetch" },
        { type: "openrouter:advisor", model: FABLE },
        CUSTOM,
      ],
      plugins: [{ id: "web" }],
      web_search_options: { search_context_size: "high" },
    }),
    chat({ tools: [CHAT_FUNCTION, CUSTOM] }),
  ],
  [
    "moonshot chat drops a tool that is not a function",
    "/moonshot/v1/chat/completions",
    chat({
      tools: [{ type: "builtin_function", function: { name: "$web_search" } }, CHAT_FUNCTION],
    }),
    chat({ tools: [CHAT_FUNCTION] }),
  ],
  [
    "moonshot responses drops web search",
    "/moonshot/v1/responses",
    { model: SONNET, input: "x", tools: [{ type: "web_search" }] },
    { model: SONNET, input: "x" },
  ],
  [
    "gemini keeps only function declarations and computer use inside each tool",
    GEMINI,
    contents({
      tools: [
        { googleSearch: {}, functionDeclarations: DECLARED },
        { google_search: {} },
        { urlContext: {} },
        { codeExecution: {} },
        { computerUse: { environment: "ENVIRONMENT_BROWSER" } },
        { googleSearchRetrieval: {} },
        { fileSearch: { fileSearchStoreNames: ["store"] } },
        { googleMaps: {} },
        { function_declarations: DECLARED, url_context: {} },
        { computer_use: {} },
      ],
      toolConfig: TOOL_CONFIG,
    }),
    contents({
      tools: [
        { functionDeclarations: DECLARED },
        { computerUse: { environment: "ENVIRONMENT_BROWSER" } },
        { function_declarations: DECLARED },
        { computer_use: {} },
      ],
      toolConfig: TOOL_CONFIG,
    }),
  ],
  [
    "gemini drops tools and the tool config when every tool was hosted",
    GEMINI,
    contents({ tools: [{ googleSearch: {} }], toolConfig: TOOL_CONFIG, tool_config: TOOL_CONFIG }),
    contents({}),
  ],
  [
    "gemini drops a hosted tool sent as one object",
    GEMINI,
    contents({ tools: { googleMaps: {} } }),
    contents({}),
  ],
  same(
    "gemini forwards function declarations as they came",
    GEMINI,
    contents({ tools: [{ functionDeclarations: DECLARED }], toolConfig: TOOL_CONFIG }),
  ),
];

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const unused = (): Promise<never> => Promise.reject(new Error("the gateway must not call this"));
const ADAPTER: DialectAdapter = {
  dialect: "postgres",
  parseAndValidateSelect: unused,
  executeReadOnly: unused,
  explainOnly: unused,
  introspectSchema: unused,
  profileEfficiency: unused,
  evalOnSyntheticInstance: unused,
  close: () => Promise.resolve(),
};

const running: GatewayServer[] = [];
let serial = 0;
afterEach(() => Promise.all(running.splice(0).map((gateway) => gateway.stop())));

async function rig() {
  serial += 1;
  const token = brand(isTrialToken, `trial_${serial.toString(16).padStart(32, "e")}`);
  const seen: Request[] = [];
  const gateway = await startGatewayServer({
    clock: { nowNs: () => 0n },
    fetch: (sent) => {
      seen.push(sent);
      return Promise.resolve(new Response(A_JSON, { headers: { "content-type": JSON_TYPE } }));
    },
    dialects: () => ADAPTER,
    providerKeys: KEYS,
    execCaps: EXPLORATORY_EXEC_CAPS,
    upstreamBases: UPSTREAM_BASES,
    mitmCacheDir: null,
  });
  running.push(gateway);
  const trial = { token, dbId: brand(isDbId, "defog_academic"), dialect: "postgres" } as const;
  const grant = { allowedModels: [SONNET], accessMode: "live-db", queryBudget: 5 } as const;
  gateway.registerTrial({ ...trial, ...grant }, () => undefined);
  const post = async (route: string, body: Body, headers: Body = {}): Promise<number> => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}/llm/${token}${route}`, {
      method: "POST",
      headers: { "content-type": JSON_TYPE, ...headers },
      body: JSON.stringify(body),
    });
    await response.text();
    return response.status;
  };
  const taints = async () =>
    (await gateway.finalizeTrial(token, { exitedAtNs: 0n, answerFileSql: null })).taintReasons;
  return { seen, post, taints };
}

for (const [name, route, sent, upstream] of CASES) {
  test(`${name}, with no taint`, async () => {
    const r = await rig();
    const status = await r.post(route, sent);
    const forwarded = await Promise.all(r.seen.map((request) => request.text()));
    expect<unknown>([status, forwarded]).toEqual([200, [JSON.stringify(upstream)]]);
    expect(await r.taints()).toEqual([]);
  });
}

test("a forbidden top-level model is still refused with a taint, hosted tools or not", async () => {
  const r = await rig();
  const body = { model: FABLE, messages: USER_TURN, tools: [CLAUDE_SEARCH], fallbacks: "default" };
  expect([await r.post(MESSAGES, body), r.seen.length]).toEqual([403, 0]);
  const forged = { kind: "unauthorized_model", detail: `request for ${FABLE}` };
  expect<unknown>(await r.taints()).toEqual([forged]);
});

const ACCOUNT_HEADERS = {
  "openai-organization": "org-sandbox",
  "openai-project": "proj_sandbox",
  "x-goog-user-project": "sandbox-project",
  "anthropic-workspace-id": "wrkspc_sandbox",
  cookie: "session=sandbox",
};
const KEPT_HEADERS = {
  "anthropic-beta": "claude-code-20250219",
  "anthropic-version": "2023-06-01",
};

test.each([
  [MESSAGES, { model: SONNET }],
  [RESPONSES, { model: SONNET }],
  [GEMINI, {}],
])("a call to %s goes upstream without the sandbox's account headers", async (route, body) => {
  const r = await rig();
  expect(await r.post(route, body, { ...ACCOUNT_HEADERS, ...KEPT_HEADERS })).toBe(200);
  const upstream = new Headers(r.seen[0]?.headers);
  const sentOn = (names: Body): Body =>
    Object.fromEntries(Object.keys(names).map((name) => [name, upstream.get(name)]));
  const absent = Object.fromEntries(Object.keys(ACCOUNT_HEADERS).map((name) => [name, null]));
  expect([r.seen.length, sentOn(ACCOUNT_HEADERS)]).toEqual([1, absent]);
  expect(sentOn(KEPT_HEADERS)).toEqual(KEPT_HEADERS);
});
