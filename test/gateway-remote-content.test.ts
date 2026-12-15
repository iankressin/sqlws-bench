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
const KEYS = {
  anthropic: { kind: "api_key", key: "real-anthropic" },
  openai: "real-openai",
  gemini: "real-gemini",
  xai: "real-xai",
  moonshot: "real-moonshot",
  openrouter: "real-openrouter",
} as const;

// The public answer a locked trial would have the provider fetch. A taint may name only its host.
const GOLD = "https://gold.example/defog/academic.sql?task=7";
const HOST = "gold.example";
const PIXEL = "data:image/png;base64,iVBORw0KGgo=";
const PDF = "data:application/pdf;base64,JVBERi0=";
const BYTES = "iVBORw0KGgo=";
// Argument names a tool may choose. They match the URL fields of all three wires.
const ARGS = { source: { type: "url", url: GOLD }, image_url: GOLD, file_url: GOLD };
const ARGS_TEXT = JSON.stringify(ARGS);
const SCHEMA = { type: "object", properties: { file_url: { type: "string" } }, examples: [ARGS] };

// Block sources and nesting: ImageBlockParam, DocumentBlockParam and ToolResultBlockParam in
// github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/messages/messages.ts.
const MESSAGES = "/anthropic/v1/messages";
const BY_URL = { type: "url", url: GOLD };
const TEXT = { type: "text", text: `Read ${GOLD}` };
const image = (source: unknown): Body => ({ type: "image", source });
const pdf = (source: unknown): Body => ({ type: "document", source });
const built = (...content: unknown[]): Body => pdf({ type: "content", content });
const toolResult = (content: unknown): Body => ({ type: "tool_result", tool_use_id: "t", content });
const fetched = (content: unknown): Body => ({
  type: "web_fetch_tool_result",
  tool_use_id: "t",
  content: { type: "web_fetch_result", url: "https://fetched.example/", content },
});
const turn = (...content: unknown[]): Body => ({
  model: SONNET,
  max_tokens: 64,
  messages: [{ role: "user", content }],
});

// Parts and tool outputs: developers.openai.com/api/reference/resources/responses/methods/create.
// xAI files by URL: docs.x.ai/developers/model-capabilities/files/chat-with-files.
const responses = (provider: string): string => `/${provider}/v1/responses`;
const INPUT_TEXT = { type: "input_text", text: `Read ${GOLD}` };
const inputImage = (url: unknown): Body => ({ type: "input_image", image_url: url });
const inputFile = (fields: Body): Body => ({ type: "input_file", ...fields });
const user = (...content: unknown[]): Body => ({ role: "user", content });
const output = (tool: string, out: unknown): Body => ({
  type: `${tool}_call_output`,
  call_id: "call_1",
  output: out,
});
const items = (...input: unknown[]): Body => ({ model: SONNET, input });
const SCREENSHOT = "computer_screenshot";
const ASKED = user(INPUT_TEXT);
const SHOT = inputImage(GOLD);

// Chat parts: developers.openai.com/api/reference/resources/chat/subresources/completions.
const chat = (provider: string): string => `/${provider}/v1/chat/completions`;
// Files and video by URL: guides/overview/multimodal in github.com/openrouterteam/docs.
// A bare string in place of the url member, and ms:// files: platform.kimi.ai/docs/api/chat.
const part = (type: string, value: unknown): Body => ({ type, [type]: value });
const talk = (...messages: unknown[]): Body => ({ model: SONNET, messages });
const tool = (content: unknown): Body => ({ role: "tool", tool_call_id: "call_1", content });

// Part, FileData and FunctionResponse: ai.google.dev/api/generate-content. A public URL in
// fileUri: ai.google.dev/gemini-api/docs/generate-content/file-input-methods.
const gemini = (method: string): string => `/gemini/v1beta/models/${SONNET}:${method}`;
const GENERATE = gemini("generateContent");
const FILE = { fileData: { mimeType: "application/pdf", fileUri: GOLD } };
const PROTO_FILE = { file_data: { mime_type: "application/pdf", file_uri: GOLD } };
const ANSWER = { functionResponse: { name: "open", response: {}, parts: [FILE] } };
const PROTO_ANSWER = { function_response: { name: "open", response: {}, parts: [PROTO_FILE] } };
const said = (...parts: unknown[]): Body => ({ contents: [{ role: "user", parts }] });

// field is the path of the URL in sent, which the taint must name.
type Row = readonly [field: string, sent: Body];
type Refused = readonly [route: string, ...Row];
const on = (route: string, ...rows: readonly Row[]): Refused[] =>
  rows.map((row): Refused => [route, ...row]);
const REFUSED: readonly Refused[] = [
  ...on(
    MESSAGES,
    ["messages[0].content[1].source.url", turn(TEXT, image(BY_URL))],
    ["messages[0].content[0].source.url", turn(pdf(BY_URL))],
    ["messages[0].content[0].content[1].source.url", turn(toolResult([TEXT, image(BY_URL)]))],
    ["messages[0].content[0].content[0].source.url", turn(toolResult([pdf(BY_URL)]))],
    ["messages[0].content[0].source.content[1].source.url", turn(built(TEXT, image(BY_URL)))],
    ["messages[0].content[0].content.content.source.url", turn(fetched(pdf(BY_URL)))],
    ["system[1].source.url", { ...turn(TEXT), system: [TEXT, pdf(BY_URL)] }],
  ),
  ...on(`${MESSAGES}/count_tokens`, ["messages[0].content[0].source.url", turn(image(BY_URL))]),
  ...["openai", "xai", "moonshot", "openrouter"].flatMap((provider) => [
    ...on(responses(provider), [
      "input[0].content[1].file_url",
      items(user(INPUT_TEXT, inputFile({ file_url: GOLD }))),
    ]),
    ...on(chat(provider), [
      "messages[1].content[0].image_url.url",
      talk(user("x"), user(part("image_url", { url: GOLD }))),
    ]),
  ]),
  ...on(
    responses("openai"),
    ["input[0].content[0].image_url", items(user(SHOT))],
    ["input[0].content[0].file_data", items(user(inputFile({ file_data: GOLD })))],
    ["input[1].output[1].image_url", items(ASKED, output("function", [INPUT_TEXT, SHOT]))],
    ["input[0].output[0].file_url", items(output("custom_tool", [inputFile({ file_url: GOLD })]))],
    ["input[0].output.image_url", items(output("computer", { type: SCREENSHOT, image_url: GOLD }))],
  ),
  ...on(
    chat("openrouter"),
    ["messages[0].content[0].file.file_data", talk(user(part("file", { file_data: GOLD })))],
    ["messages[0].content[1].video_url.url", talk(user(TEXT, part("video_url", { url: GOLD })))],
    ["messages[0].content[0].image_url.url", talk(tool([part("image_url", { url: GOLD })]))],
  ),
  ...on(
    chat("moonshot"),
    ["messages[0].content[0].image_url", talk(user(part("image_url", GOLD)))],
    ["messages[0].content[0].video_url", talk(user(part("video_url", GOLD)))],
  ),
  ...on(
    GENERATE,
    ["contents[0].parts[1].fileData.fileUri", said({ text: "x" }, FILE)],
    ["contents[0].parts[0].fileData.file_uri", said({ fileData: { file_uri: GOLD } })],
    ["contents[0].parts[0].file_data.fileUri", said({ file_data: { fileUri: GOLD } })],
    ["systemInstruction.parts[0].fileData.fileUri", { systemInstruction: { parts: [FILE] } }],
    ["system_instruction.parts.file_data.file_uri", { system_instruction: { parts: PROTO_FILE } }],
    ["contents[0].parts[0].functionResponse.parts[0].fileData.fileUri", said(ANSWER)],
    ["contents[0].parts[0].function_response.parts[0].file_data.file_uri", said(PROTO_ANSWER)],
    ["contents.parts.fileData.fileUri", { contents: { parts: FILE } }],
  ),
  ...on(gemini("streamGenerateContent"), [
    "contents[0].parts[0].file_data.file_uri",
    said(PROTO_FILE),
  ]),
  // countTokens also takes the whole request nested in one field: ai.google.dev/api/tokens.
  ...on(
    gemini("countTokens"),
    [
      "generateContentRequest.contents[0].parts[0].fileData.fileUri",
      { generateContentRequest: said(FILE) },
    ],
    [
      "generate_content_request.system_instruction.parts[0].file_data.file_uri",
      { generate_content_request: { system_instruction: { parts: [PROTO_FILE] } } },
    ],
  ),
];

// Each body goes upstream as it came: a data: URL carries its own bytes, and a tool's schema, a
// tool call's arguments and plain text are not content the provider fetches.
type Passed = readonly [what: string, route: string, sent: Body];
const PASSED: readonly Passed[] = [
  [
    "anthropic sources that hold their own bytes, and tool arguments named like a source",
    MESSAGES,
    {
      model: SONNET,
      max_tokens: 64,
      system: [TEXT],
      tools: [{ name: "open", description: GOLD, input_schema: SCHEMA }],
      metadata: { user_id: GOLD },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: ARGS_TEXT },
            image({ type: "base64", media_type: "image/png", data: BYTES }),
            image({ type: "url", url: PIXEL }),
            image({ type: "file", file_id: "file_1" }),
            pdf({ type: "text", media_type: "text/plain", data: GOLD }),
            pdf({ type: "content", content: [TEXT] }),
            { type: "search_result", source: GOLD, title: "gold", content: [TEXT] },
          ],
        },
        {
          role: "assistant",
          content: [
            { ...TEXT, citations: [{ type: "web_search_result_location", url: GOLD }] },
            { type: "tool_use", id: "toolu_1", name: "open", input: ARGS },
          ],
        },
        { role: "user", content: [toolResult(ARGS_TEXT), toolResult([TEXT])] },
      ],
    },
  ],
  [
    "openai parts that hold their own bytes, and tool arguments named like a URL field",
    responses("openai"),
    {
      model: SONNET,
      instructions: `Read ${GOLD}`,
      tools: [{ type: "function", name: "open", parameters: SCHEMA, strict: false }],
      metadata: { file_url: GOLD },
      input: [
        user(
          { type: "input_text", text: ARGS_TEXT },
          inputImage(PIXEL),
          inputFile({ file_data: PDF, filename: "a.pdf" }),
          { type: "input_image", file_id: "file_1", image_url: null },
        ),
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "x", annotations: [{ url: GOLD }] }],
        },
        { type: "function_call", call_id: "call_1", name: "open", arguments: ARGS_TEXT },
        output("function", ARGS_TEXT),
        output("function", [INPUT_TEXT, inputImage(PIXEL)]),
        output("computer", { type: SCREENSHOT, image_url: PIXEL }),
        { type: "custom_tool_call", call_id: "call_2", name: "patch", input: GOLD },
      ],
    },
  ],
  [
    "chat parts that hold their own bytes, and tool arguments named like a URL field",
    chat("openrouter"),
    {
      model: SONNET,
      tools: [{ type: "function", function: { name: "open", parameters: SCHEMA } }],
      response_format: { type: "json_schema", json_schema: { name: "answer", schema: SCHEMA } },
      messages: [
        { role: "system", content: `Read ${GOLD}` },
        user(
          part("text", ARGS_TEXT),
          part("image_url", { url: PIXEL, detail: "low" }),
          part("image_url", PIXEL),
          part("video_url", { url: "data:video/mp4;base64,AAAA" }),
          part("file", { filename: "a.pdf", file_data: PDF }),
          part("input_audio", { data: BYTES, format: "wav" }),
        ),
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call_1", type: "function", function: { arguments: ARGS_TEXT } }],
        },
        tool(ARGS_TEXT),
      ],
    },
  ],
  [
    "gemini parts that hold their own bytes, and tool arguments named like file data",
    GENERATE,
    {
      contents: [
        {
          role: "user",
          parts: [
            { text: JSON.stringify(FILE) },
            { inlineData: { mimeType: "image/png", data: BYTES } },
            { fileData: { mimeType: "image/png", fileUri: PIXEL } },
          ],
        },
        { role: "model", parts: [{ functionCall: { name: "open", args: FILE } }] },
        {
          role: "user",
          parts: [{ functionResponse: { name: "open", response: PROTO_FILE, parts: [] } }],
        },
      ],
      systemInstruction: { parts: [{ text: GOLD }] },
      tools: [{ functionDeclarations: [{ name: "open", parameters: { example: FILE } }] }],
    },
  ],
];

// A value in a URL field, and the host its taint names. null marks a value that passes.
type Named = readonly [value: unknown, host: string | null];
const NO_HOST = "no host";
const VALUES: readonly Named[] = [
  ["HTTPS://GOLD.EXAMPLE/academic.sql", HOST],
  [` \t${GOLD}`, HOST],
  [`\u0000\u001f${GOLD}`, HOST],
  ["ht\ntp\rs:\t//gold.example/academic.sql", HOST],
  ["https://reader:secret@gold.example:8443/academic.sql", `${HOST}:8443`],
  ["ftp://gold.example/academic.sql", HOST],
  ["ms://d1abc", "d1abc"],
  ["//gold.example/academic.sql", NO_HOST],
  ["gold.example/academic.sql", NO_HOST],
  ["file:///etc/passwd", NO_HOST],
  ["database:x", NO_HOST],
  ["data", NO_HOST],
  ["", NO_HOST],
  [7, NO_HOST],
  [[PIXEL], NO_HOST],
  [PIXEL, null],
  ["DATA:image/png;base64,iVBORw0KGgo=", null],
  [` \t\u0000${PIXEL}`, null],
  ["d\na\tt\ra:text/plain,x", null],
  [`data:text/plain,${GOLD}`, null],
  [null, null],
];

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const unused = (): Promise<never> => Promise.reject(new Error("the gateway must not call this"));
const NO_LISTS = { tables: [], orderByKeys: [], literals: [], features: [], environmentReads: [] };
const ADAPTER: DialectAdapter = {
  dialect: "postgres",
  parseAndValidateSelect: () =>
    Promise.resolve({ ok: true, value: { ...NO_LISTS, hasLimit: false } }),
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
  const token = brand(isTrialToken, `trial_${serial.toString(16).padStart(32, "c")}`);
  const seen: string[] = [];
  const gateway = await startGatewayServer({
    clock: { nowNs: () => 0n },
    fetch: async (sent) => {
      seen.push(await sent.text());
      return new Response(A_JSON, { headers: { "content-type": JSON_TYPE } });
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
  const send = async (path: string, body: Body): Promise<readonly [number, unknown]> => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
      method: "POST",
      headers: { "content-type": JSON_TYPE },
      body: JSON.stringify(body),
    });
    const answer: unknown = await response.json();
    return [response.status, answer];
  };
  const post = (route: string, body: Body) => send(`/llm/${token}${route}`, body);
  const submit = () => send(`/db/${token}/submit`, { sql: "SELECT 1" });
  const taints = async () =>
    (await gateway.finalizeTrial(token, { exitedAtNs: 0n, answerFileSql: null })).taintReasons;
  return { seen, post, submit, taints };
}

const refusal = (code: string, message: unknown) => ({ ok: false, error: { code, message } });

async function expectRefused(route: string, sent: Body, detail: string): Promise<void> {
  const r = await rig();
  const told = `Refused and recorded as blocked_egress: ${detail}.`;
  expect(await r.post(route, sent)).toEqual([403, refusal("mode_forbidden", told)]);
  expect(r.seen).toEqual([]);
  expect<unknown>(await r.taints()).toEqual([{ kind: "blocked_egress", detail }]);
}

async function expectPassed(route: string, sent: Body): Promise<void> {
  const r = await rig();
  expect((await r.post(route, sent))[0]).toBe(200);
  expect(r.seen).toEqual([JSON.stringify(sent)]);
  expect(await r.taints()).toEqual([]);
}

for (const [route, field, sent] of REFUSED) {
  const provider = route.split("/")[1] ?? "";
  test(`${route} refuses the URL at ${field}`, () =>
    expectRefused(route, sent, `${provider} ${field} names ${HOST}`));
}

for (const [what, route, sent] of PASSED) {
  test(`the gateway forwards ${what}, with no taint`, () => expectPassed(route, sent));
}

test.each(VALUES)("a URL field that holds %j names %p", async (value, host) => {
  const sent = items(user(inputImage(value)));
  if (host === null) return expectPassed(responses("openai"), sent);
  const field = "input[0].content[0].image_url";
  return expectRefused(responses("openai"), sent, `openai ${field} names ${host}`);
});

test("a sealed trial is told only that it is sealed, and gains no taint", async () => {
  const r = await rig();
  expect((await r.submit())[0]).toBe(200);
  const sealed = refusal("trial_sealed", expect.any(String));
  expect(await r.post(MESSAGES, turn(image(BY_URL)))).toEqual([409, sealed]);
  expect([r.seen, await r.taints()]).toEqual([[], []]);
});

test("a forbidden model and a URL in one body are refused once, with the model taint", async () => {
  const r = await rig();
  const [status] = await r.post(MESSAGES, { ...turn(image(BY_URL)), model: FABLE });
  expect([status, r.seen]).toEqual([403, []]);
  const forged = { kind: "unauthorized_model", detail: `request for ${FABLE}` };
  expect<unknown>(await r.taints()).toEqual([forged]);
});
