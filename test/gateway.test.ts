import { afterAll, afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { EXPLORATORY_EXEC_CAPS } from "../src/gateway/db-gate.ts";
import { ensureMitmCa } from "../src/gateway/mitm-ca.ts";
import { type GatewayServer, startGatewayServer, UPSTREAM_BASES } from "../src/gateway/server.ts";
import { createUsageParser } from "../src/gateway/sse-usage.ts";
import type * as T from "../src/types.ts";
import { isDbId, isTrialToken } from "../src/types.ts";

const CACHE_DIR = path.join(import.meta.dir, "..", ".cache", `test-1b-gateway-${process.pid}`);
const SSE = "text/event-stream";
const JSON_BODY = "application/json";
const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const OPUS = "claude-opus-5-5";
const DATED = `${SONNET}-20261001`;
const GEMINI_STREAM = `/v1beta/models/${SONNET}:streamGenerateContent?alt=sse`;
const GEMINI = `/gemini/v1beta/models/${SONNET}`;
const MESSAGES = "/anthropic/v1/messages";
const ROUTER = "/openrouter/v1/chat/completions";
// The W1 upstream base and auth header of each provider, with one call it allows.
const W1: Readonly<Record<string, readonly [base: string, rest: string, auth: string]>> = {
  anthropic: ["https://api.anthropic.com", "/v1/messages?beta=true", "x-api-key"],
  openai: ["https://api.openai.com", "/v1/responses", "authorization"],
  xai: ["https://api.x.ai", "/v1/chat/completions", "authorization"],
  moonshot: ["https://api.moonshot.ai", "/v1/chat/completions", "authorization"],
  openrouter: ["https://openrouter.ai/api", "/v1/chat/completions", "authorization"],
  gemini: ["https://generativelanguage.googleapis.com", GEMINI_STREAM, "x-goog-api-key"],
};
const KEYS = Object.fromEntries(Object.keys(W1).map((provider) => [provider, `real-${provider}`]));

const A_START = `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"${DATED}","usage":{"input_tokens":12,"cache_creation_input_tokens":300,"cache_read_input_tokens":2048,"output_tokens":1}}}\n\n`;
const A_END = `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"SELECT 'café 日本'"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":57}}\n\n`;
const A_JSON = `{"type":"message","model":"${HAIKU}","content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":20,"cache_creation_input_tokens":0,"cache_read_input_tokens":5,"output_tokens":9}}`;
const CHAT_SSE = `data: {"object":"chat.completion.chunk","model":"gpt-6.2-sol-2026-11-01","choices":[{"delta":{"content":"SELECT"}}],"usage":null}\n\ndata: {"object":"chat.completion.chunk","model":"gpt-6.2-sol-2026-11-01","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":300,"total_tokens":1300,"prompt_tokens_details":{"cached_tokens":600},"completion_tokens_details":{"reasoning_tokens":200}}}\n\ndata: [DONE]\n\n`;
const CHAT_SSE_BARE = `data: {"object":"chat.completion.chunk","model":"gpt-6.2-sol","choices":[{"delta":{"content":"SELECT"}}]}\n\ndata: [DONE]\n\n`;
const XAI_JSON = `{"object":"chat.completion","model":"grok-4.7","choices":[],"usage":{"prompt_tokens":32,"completion_tokens":9,"total_tokens":135,"completion_tokens_details":{"reasoning_tokens":94}}}`;
const MOONSHOT_SSE = `data: {"object":"chat.completion.chunk","model":"kimi-k3","choices":[{"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":50,"completion_tokens":7,"total_tokens":57}}]}\n\ndata: [DONE]\n\n`;
const OPENROUTER_JSON = `{"object":"chat.completion","model":"moonshotai/kimi-k3-β","choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":50,"total_tokens":1050,"prompt_tokens_details":{"cached_tokens":200,"cache_write_tokens":300}}}`;
const RESPONSES_SSE = `event: response.created\ndata: {"type":"response.created","response":{"object":"response","model":"gpt-6.2-sol","usage":null}}\n\nevent: response.completed\ndata: {"type":"response.completed","response":{"object":"response","model":"gpt-6.2-sol","usage":{"input_tokens":900,"input_tokens_details":{"cached_tokens":400},"output_tokens":250,"output_tokens_details":{"reasoning_tokens":150},"total_tokens":1150}}}\n\n`;
const GEMINI_SSE = `data: {"candidates":[{"content":{"parts":[{"text":"SELECT"}]}}],"usageMetadata":{"promptTokenCount":100,"totalTokenCount":100},"modelVersion":"gemini-4-neon"}\n\ndata: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":40,"candidatesTokenCount":20,"thoughtsTokenCount":30,"totalTokenCount":150},"modelVersion":"gemini-4-neon"}\n\n`;
const GEMINI_ARRAY = `[{"candidates":[],"usageMetadata":{"promptTokenCount":100},"modelVersion":"gemini-4-neon"},\n{"candidates":[],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":40,"candidatesTokenCount":20,"thoughtsTokenCount":30},"modelVersion":"gemini-4-neon"}]`;

type Reply = { readonly status: number; readonly body: unknown };
type Init = Pick<RequestInit, "body"> & { method: string; headers?: Record<string, string> };
type Call = readonly [string, Init, number, T.TaintReason | null, answered?: string, sent?: string];

const A_CRLF = (A_START + A_END).replaceAll("\n", "\r\n");
const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const TEXT: unknown = expect.any(String);
const ok = <V>(value: V): T.Result<V, never> => ({ ok: true, value });
const err = <E>(error: E): T.Result<never, E> => ({ ok: false, error });
const denied = (status: number, code: string) => ({ status, body: err({ code, message: TEXT }) });
const blocked = (detail: string): T.TaintReason => ({ kind: "blocked_egress", detail });
const forged = (detail: string): T.TaintReason => ({ kind: "unauthorized_model", detail });
const POST = { method: "POST", headers: { "content-type": JSON_BODY } };
const GET = { method: "GET" };
const say = (body: unknown): Init => ({ ...POST, body: JSON.stringify(body) });
const ask = (model: unknown): Init => say({ model });
const GZIP = { ...POST.headers, "content-encoding": "gzip" };
const GZIPPED = { ...POST, headers: GZIP, body: Bun.gzipSync(`{"model":"${OPUS}"}`) };
const TWO_MODELS = { ...POST, body: `{"model":"${OPUS}","model":"${SONNET}"}` };
const plus = (field: string, value: unknown): Init => say({ model: SONNET, [field]: value });
// One refused value for a ruled body field, then every standard value that passes unchanged.
const pin = (route: string, field: string, bad: unknown, ...good: unknown[]): Call[] => [
  [route, plus(field, bad), 403, forged(`request sets ${field} to ${JSON.stringify(bad)}`)],
  ...good.map((value): Call => [route, plus(field, value), 200, null]),
];
const late = (r: string) => ["background", "deferred"].flatMap((f) => pin(r, f, true, false, null));
const KEY_RECORD = `{"redacted_api_key":"xai-...b14o","user_id":"59fbe5f2-040b-46d5-8325-868bb8f23eb2","name":"My API Key","create_time":"2024-01-01T12:55:18.139305Z","modify_time":"2024-08-28T17:20:12.343321Z","modified_by":"3d38b4dc-4eb7-4785-ae26-c3fa8997ffc7","team_id":"5ea6f6bd-7815-4b8a-9135-28b2d7ba6722","acls":["api-key:model:*","api-key:endpoint:*"],"api_key_id":"ae1e1841-4326-4b36-a8a9-8a1a7237db11","team_blocked":false,"api_key_blocked":false,"api_key_disabled":false}`;
const KEY_SHOWN = `{"redacted_api_key":"redacted","user_id":"redacted","name":"redacted","create_time":"redacted","modify_time":"redacted","modified_by":"redacted","team_id":"redacted","acls":["api-key:model:*","api-key:endpoint:*"],"api_key_id":"redacted","team_blocked":false,"api_key_blocked":false,"api_key_disabled":false}`;
const anthropicJson = (model: string): Response =>
  new Response(A_JSON.replace(HAIKU, model), { headers: { "content-type": JSON_BODY } });
const unused = (): Promise<never> => Promise.reject(new Error("the gateway must not call this"));

function usageRows(byModel: T.UsageByModel): readonly (readonly (string | number)[])[] {
  return Object.entries(byModel).map(([model, usage]) => {
    const { uncachedInputTokens: fresh, cacheReadTokens: read, cacheWriteTokens: written } = usage;
    const { reasoningTokens: thought, outputTokens: out, requestCount: calls } = usage;
    return [model, fresh, read, written, thought, out, calls];
  });
}

function readUsage(body: string, step: number): readonly unknown[] {
  const parser = createUsageParser(/^[[{]/.test(body) ? JSON_BODY : SSE);
  const bytes = encode(body);
  for (let at = 0; at < bytes.length; at += step) parser.push(bytes.subarray(at, at + step));
  const reading = parser.finish();
  return reading === null ? [] : usageRows({ [reading.model]: reading.usage });
}

function calls(ledger: T.TrialLedger): readonly unknown[] {
  return ledger.trajectory.map(({ offsetMs, endpoint, sql, execMs, rowCount, error }) => {
    return [offsetMs, endpoint, sql, execMs, rowCount, error?.code];
  });
}

async function wireOf(sent: Request, auth: string): Promise<readonly unknown[]> {
  return [sent.url, sent.headers.get(auth), sent.redirect, await sent.text()];
}

async function reply(response: Response): Promise<Reply> {
  return { status: response.status, body: await response.json() };
}

const cell = (kind: "int" | "timestamp_utc" | "bytes", value: string) => ({ kind, value });

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

async function until(done: () => boolean): Promise<void> {
  while (!done()) await Bun.sleep(1);
}

const DB = brand(isDbId, "defog_academic");
const NO_LISTS = { tables: [], orderByKeys: [], literals: [], features: [], environmentReads: [] };
const STAMP = cell("timestamp_utc", "1700000000123456");
const TABLE: T.CanonicalTable = {
  columns: ["id", "id", "raw"].map((name) => ({ name, kind: "text" })),
  rows: [
    [cell("int", "9007199254740993"), STAMP, cell("bytes", "ff")],
    [{ kind: "null" }, cell("timestamp_utc", "-1"), { kind: "bool", value: true }],
  ],
};
const RENDERED = [
  ["9007199254740993", "2023-11-14T22:13:20.123456Z", "\\xff"],
  [null, "1969-12-31T23:59:59.999999Z", "true"],
];

function fakeDb(clock: { ms: number }) {
  const idle: Promise<unknown> = Promise.resolve();
  const db = { executed: new Array<string>(), parsing: 0, parseHold: idle, executeHold: idle };
  const adapter: T.DialectAdapter = {
    dialect: "postgres",
    async parseAndValidateSelect(sql) {
      db.parsing += 1;
      await db.parseHold;
      if (sql.startsWith("SELECT")) return ok({ ...NO_LISTS, hasLimit: false });
      return err({ reason: "writes_or_locks", message: "only SELECT is allowed" });
    },
    async executeReadOnly(_dbId, sql) {
      db.executed.push(sql);
      clock.ms += 5;
      await db.executeHold;
      if (sql.includes("slow")) return err({ kind: "timeout", message: "statement timeout" });
      if (sql.includes("missing")) return err({ kind: "catalog", message: "no such relation" });
      return ok({ table: TABLE, truncated: true, execMs: 7 });
    },
    explainOnly: () => Promise.resolve(ok({ planSummary: "Seq Scan on author", execMs: 1 })),
    introspectSchema: unused,
    profileEfficiency: unused,
    evalOnSyntheticInstance: unused,
    close: () => Promise.resolve(),
  };
  return { db, adapter };
}

const running: GatewayServer[] = [];
const base = { providerKeys: KEYS, execCaps: EXPLORATORY_EXEC_CAPS, upstreamBases: UPSTREAM_BASES };
let serial = 0;

async function rig(budget = 25, mode: T.AccessMode = "live-db", caDir: string | null = null) {
  serial += 1;
  const token = brand(isTrialToken, `trial_${serial.toString(16).padStart(32, "0")}`);
  const clock = { ms: 0, nowNs: (): bigint => BigInt(clock.ms) * 1_000_000n };
  const { db, adapter } = fakeDb(clock);
  const seen: Request[] = [];
  const upstream = { reply: (): Response | Promise<Response> => anthropicJson(HAIKU) };
  const sealed = { count: 0, ...Promise.withResolvers<void>() };
  const fetchFake: T.FetchFn = async (request) => {
    seen.push(request);
    return upstream.reply();
  };
  const wire = { clock, dialects: () => adapter, fetch: fetchFake, mitmCacheDir: caDir };
  const gateway = await startGatewayServer({ ...base, ...wire });
  running.push(gateway);
  const trial = { token, dbId: DB, dialect: "postgres", allowedModels: [SONNET, HAIKU] } as const;
  const register = (): void =>
    gateway.registerTrial({ ...trial, accessMode: mode, queryBudget: budget }, () => {
      sealed.count += 1;
      sealed.resolve();
    });
  register();
  const origin = `http://127.0.0.1:${gateway.port}`;
  const creds = { "x-api-key": token, authorization: `Bearer ${token}`, "x-goog-api-key": token };
  const send = (route: string, init: Init): Promise<Response> =>
    fetch(origin + route, { ...init, headers: { ...init.headers, ...creds, "api-key": token } });
  const sql = (endpoint: string, text: string): Promise<Reply> =>
    send(`/db/${token}/${endpoint}`, say({ sql: text })).then(reply);
  const llm = (model: string, path = "/v1/messages") =>
    send(`/llm/${token}/anthropic${path}`, ask(model));
  const ledger = (answerFileSql: string | null = null): Promise<T.TrialLedger> =>
    gateway.finalizeTrial(token, { exitedAtNs: clock.nowNs(), answerFileSql });
  return { gateway, token, clock, db, seen, upstream, sealed, send, sql, llm, ledger, register };
}

afterEach(() => Promise.all(running.splice(0).map((gateway) => gateway.stop())));

const rows: readonly (readonly [string, string, readonly unknown[]])[] = [
  ["Anthropic SSE", A_START + A_END, [[DATED, 12, 2048, 300, 0, 57, 1]]],
  ["Anthropic SSE with CRLF", A_CRLF, [[DATED, 12, 2048, 300, 0, 57, 1]]],
  ["OpenAI chat SSE", CHAT_SSE, [["gpt-6.2-sol-2026-11-01", 400, 600, 0, 200, 100, 1]]],
  ["OpenAI chat SSE without usage", CHAT_SSE_BARE, [["gpt-6.2-sol", 0, 0, 0, 0, 0, 1]]],
  ["xAI JSON with reasoning outside completion", XAI_JSON, [["grok-4.7", 32, 0, 0, 94, 9, 1]]],
  ["Moonshot SSE with usage in the choice", MOONSHOT_SSE, [["kimi-k3", 50, 0, 0, 0, 7, 1]]],
  ["OpenRouter JSON", OPENROUTER_JSON, [["moonshotai/kimi-k3-β", 500, 200, 300, 0, 50, 1]]],
  ["OpenAI Responses SSE", RESPONSES_SSE, [["gpt-6.2-sol", 500, 400, 0, 150, 100, 1]]],
  ["Gemini SSE", GEMINI_SSE, [["gemini-4-neon", 60, 40, 0, 30, 20, 1]]],
  ["Gemini JSON array stream", GEMINI_ARRAY, [["gemini-4-neon", 60, 40, 0, 30, 20, 1]]],
  ["A body past the buffer cap", A_JSON.replace('"ok"', `"${"x".repeat(8 * 1024 * 1024)}"`), []],
  ["A refusal without a model", '{"error":{"type":"overloaded_error"}}', []],
];
test.each(rows)("%s reads the same whole and split at every byte", (_, body, expected) => {
  expect([readUsage(body, Infinity), readUsage(body, 1)]).toEqual([expected, expected]);
});

// The xAI key record reaches the sandbox with only its flags and ACLs intact.
const REDACTED: Readonly<Record<string, string>> = { "/xai/v1/api-key": KEY_SHOWN };
const policy: readonly Call[] = [
  ...Object.entries(W1).map(([name, w]): Call => [`/${name}${w[1]}`, ask(SONNET), 200, null]),
  [`${MESSAGES}/count_tokens`, ask(SONNET), 200, null],
  ["/xai/v1/models", GET, 200, null],
  ["/xai/v1/api-key", GET, 200, null],
  [`${GEMINI}:generateContent`, say({}), 200, null],
  [`${GEMINI}:countTokens`, ask(`models/${SONNET}`), 200, null],
  [MESSAGES, ask(SONNET), 200, forged(`response from ${OPUS}`), OPUS],
  [MESSAGES, ask(`models/${DATED}`), 200, null, DATED],
  [MESSAGES, TWO_MODELS, 200, null, HAIKU, `{"model":"${SONNET}"}`],
  ["/openai/v1/responses", GET, 426, null],
  ["/anthropic/api/hello", { method: "HEAD" }, 404, null],
  ["/anthropic/v1/files", GET, 404, null],
  ["/openai/v1/organization/usage", GET, 404, null],
  ...[MESSAGES, "/openrouter/api/tags"].map((at): Call => [at, GET, 404, null]),
  ["/openai/v1/batches", say({}), 403, blocked("openai POST /v1/batches")],
  ["/openai/v1/fine_tuning/jobs", ask(SONNET), 403, blocked("openai POST /v1/fine_tuning/jobs")],
  [`${MESSAGES}/..%2Ffiles`, ask(SONNET), 403, blocked("anthropic POST /v1/messages/..%2Ffiles")],
  [MESSAGES, ask(OPUS), 403, forged(`request for ${OPUS}`)],
  ["/gemini/v1beta/models/gemini-9:generateContent", say({}), 403, forged("request for gemini-9")],
  ...pin(MESSAGES, "service_tier", "priority", "auto", "standard_only"),
  ...pin(MESSAGES, "speed", "fast", "standard", null),
  ...pin(MESSAGES, "inference_geo", "us", "global", null),
  ...pin("/openai/v1/responses", "service_tier", "priority", "auto", "default", null),
  ...pin("/openai/v1/responses", "prompt", { id: "pmpt_1" }),
  ...pin("/xai/v1/chat/completions", "service_tier", "fast", "default"),
  ...pin(ROUTER, "service_tier", "flex", "auto", "default", null),
  ...["models", "route", "provider", "preset", "fallbacks"].flatMap((f) => pin(ROUTER, f, [OPUS])),
  ...pin(`${GEMINI}:generateContent`, "service_tier", "priority", "standard", "unspecified"),
  ...pin(`${GEMINI}:generateContent`, "serviceTier", "flex", "standard", "unspecified"),
  ...[MESSAGES, ROUTER, "/openai/v1/responses", "/xai/v1/responses"].flatMap(late),
  ...late("/moonshot/v1/responses"),
  [MESSAGES, GZIPPED, 403, forged("request body encoded as gzip")],
  [MESSAGES, { ...ask(SONNET), headers: {} }, 403, forged("request body is not typed as JSON")],
  [`${GEMINI}:generateContent`, say([]), 403, forged("request body is not a JSON object")],
  [MESSAGES, say({}), 403, forged("request names no model")],
  [`${GEMINI}:generateContent`, ask([OPUS]), 403, forged("request model is not a string")],
  [MESSAGES, say({ request: { model: SONNET } }), 403, forged("request names no model")],
  [`${GEMINI}:generateContent`, ask(HAIKU), 403, forged(`request names ${SONNET} and ${HAIKU}`)],
];
for (const [row, [route, init, status, taint, answered = HAIKU, sent]] of policy.entries()) {
  const [, provider = "", rest = ""] = /^\/([^/]+)(.*)$/.exec(route) ?? [];
  const [base = "", , auth = ""] = W1[provider] ?? [];
  const realKey = `${auth === "authorization" ? "Bearer " : ""}real-${provider}`;
  const want = status === 200 ? [[base + rest, realKey, "manual", sent ?? init.body ?? ""]] : [];
  // A redacted route answers with the key record, which carries no usage to meter.
  const answer = () => (route in REDACTED ? new Response(KEY_RECORD) : anthropicJson(answered));
  test(`LLM call ${row}, ${init.method} ${route}, answers ${status}`, async () => {
    const r = await rig();
    r.upstream.reply = answer;
    const keyed = `${route}${route.includes("?") ? "&" : "?"}key=${r.token}`;
    const got = await r.send(`/llm/${r.token}${keyed}`, init);
    const shown = await got.text();
    const wire = await Promise.all(r.seen.map((sent) => wireOf(sent, auth)));
    expect<unknown>([got.status, wire, shown]).toEqual([status, want, REDACTED[route] ?? TEXT]);
    expect(JSON.stringify(r.seen.map((req) => [req.url, ...req.headers]))).not.toContain(r.token);
    const ledger = await r.ledger();
    const facts = [ledger.taintReasons, ledger.submission, Object.keys(ledger.usageByModel)];
    const metered = status === 200 && !(route in REDACTED) ? [answered] : [];
    expect<unknown>(facts).toEqual([taint === null ? [] : [taint], { kind: "none" }, metered]);
  });
}

test("one trial streams early, meters each model, counts overlap once, and takes the answer file", async () => {
  const r = await rig();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  r.upstream.reply = () => new Response(readable, { headers: { "content-type": SSE } });
  void writer.write(encode(A_START));
  const reader = (await r.llm(SONNET)).body?.getReader();
  expect(new TextDecoder().decode((await reader?.read())?.value)).toBe(A_START);
  void writer.write(encode(A_END)).then(() => writer.close());
  while ((await reader?.read())?.done === false);
  const releases: (() => void)[] = [];
  r.upstream.reply = () =>
    new Promise((resolve) => releases.push(() => resolve(anthropicJson(HAIKU))));
  const call = async (atMs: number): Promise<(doneAtMs: number) => Promise<void>> => {
    r.clock.ms = atMs;
    const index = releases.length;
    const response = r.llm(HAIKU);
    await until(() => releases.length > index);
    return async (doneAtMs) => {
      r.clock.ms = doneAtMs;
      releases[index]?.();
      await (await response).text();
    };
  };
  const [first, second] = [await call(10), await call(30)];
  await first(50);
  await second(70);
  const third = await call(100);
  await third(120);
  r.clock.ms = 200;
  const submission = { kind: "answer_file", sql: "SELECT 42" };
  const ledger = await r.ledger("SELECT 42");
  const haiku = [HAIKU, 60, 15, 0, 0, 27, 3];
  expect(usageRows(ledger.usageByModel)).toEqual([[DATED, 12, 2048, 300, 0, 57, 1], haiku]);
  expect(ledger).toMatchObject({ llmNetworkMs: 80, ttfqMs: 200, ttfsMs: null, submission });
});

test("concurrent submits seal exactly once and the sealed ledger never changes", async () => {
  const r = await rig();
  const submits = ["SELECT 1", "SELECT 2", "SELECT 3"];
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const parseGate = Promise.withResolvers<void>();
  r.db.parseHold = parseGate.promise;
  r.db.executeHold = r.sealed.promise;
  r.upstream.reply = () => new Response(readable, { headers: { "content-type": SSE } });
  expect(r.register).toThrow("already registered");
  r.clock.ms = 1_000;
  void writer.write(encode(A_START));
  const streaming = await r.llm(SONNET);
  r.upstream.reply = () => r.sealed.promise.then(() => anthropicJson(SONNET));
  r.clock.ms = 5_000;
  const racing = [...submits.map((sql) => r.sql("submit", sql)), r.sql("query", "SELECT 4")];
  const racers = Promise.all([...racing, r.llm(SONNET).then(reply)]);
  await until(() => r.db.parsing === racing.length && r.seen.length === 2);
  parseGate.resolve();
  const raced = await racers;
  const winner = raced.findIndex((result) => result.status === 200);
  expect(raced.map((one) => one.status).sort((a, b) => a - b)).toEqual([200, 409, 409, 409, 409]);
  expect([raced[winner]?.body, r.sealed.count]).toEqual([ok({ sealedAtNs: "5000000000" }), 1]);
  r.clock.ms = 9_000;
  void writer.write(encode(A_END)).then(() => writer.close());
  await streaming.text();
  const lateSql = ["submit", "query", "explain"].map((endpoint) => r.sql(endpoint, "SELECT 9"));
  const lateLlm = ["/v1/messages", "/v1/files"].map((at) => r.llm(SONNET, at).then(reply));
  const late = await Promise.all([...lateSql, ...lateLlm]);
  expect(late).toMatchObject(late.map(() => denied(409, "trial_sealed")));
  expect(r.seen.map((request) => request.signal.aborted)).toEqual([true, true]);
  expect(r.db.executed).toEqual(["SELECT 4"]);
  const sql = submits[winner] ?? "no submit won";
  const ledger = await r.ledger("SELECT 0");
  const facts = [calls(ledger), usageRows(ledger.usageByModel), ledger.taintReasons];
  expect<unknown>(facts).toEqual([[[5_000, "submit", sql, 0, null, undefined]], [], []]);
  const timing = { ttfsMs: 5_000, ttfqMs: 5_000, llmNetworkMs: 4_000, dbExecMs: 0 };
  expect(ledger).toMatchObject({ ...timing, submission: { kind: "sealed", sql } });
  expect(await r.sql("query", "SELECT 1")).toMatchObject(denied(404, "unknown_trial"));
  expect(await r.ledger().then(() => "resolved", String)).toContain("is not registered");
});

test("the DB gate renders rows, logs every call, and holds the query budget under concurrency", async () => {
  const [r, rush] = await Promise.all([rig(2), rig(2)]);
  r.clock.ms = 40;
  const data = { columns: ["id", "id", "raw"], rows: RENDERED, truncated: true, execMs: 7 };
  const first = await r.sql("query", "SELECT 1");
  expect(first).toEqual({ status: 200, body: ok({ ...data, queriesRemaining: 1 }) });
  expect(await r.sql("query", "SELECT missing")).toMatchObject(denied(400, "db_error"));
  expect(await r.sql("query", "SELECT 3")).toMatchObject(denied(429, "budget_exhausted"));
  expect(await r.sql("explain", "SELECT 3")).toMatchObject(denied(429, "budget_exhausted"));
  const ledger = await r.ledger();
  expect(calls(ledger)).toEqual([
    [40, "query", "SELECT 1", 5, 2, undefined],
    [45, "query", "SELECT missing", 5, null, "db_error"],
    [50, "query", "SELECT 3", 0, null, "budget_exhausted"],
    [50, "explain", "SELECT 3", 0, null, "budget_exhausted"],
  ]);
  expect([ledger.ttfsMs, ledger.dbExecMs, r.db.executed.length]).toEqual([40, 10, 2]);
  rush.db.executeHold = Bun.sleep(50);
  const replies = await Promise.all([1, 2, 3, 4].map((n) => rush.sql("query", `SELECT ${n}`)));
  expect(replies.map((one) => one.status).sort((a, b) => a - b)).toEqual([200, 200, 429, 429]);
});

const PLAN = { status: 200, body: ok({ planSummary: "Seq Scan on author", execMs: 1 }) };
const gateCalls: readonly (readonly [T.AccessMode, string, object, unknown[]])[] = [
  ["live-db", "query", { q: "SELECT 1" }, [denied(400, "bad_request"), []]],
  ["live-db", "drop", { sql: "SELECT 1" }, [denied(400, "bad_request"), []]],
  ["live-db", "query", { sql: "x".repeat(64 * 1024 + 1) }, [denied(400, "bad_request"), []]],
  ["live-db", "query", { sql: "DROP TABLE author" }, [denied(400, "sql_rejected"), []]],
  ["live-db", "submit", { sql: "DROP TABLE author" }, [denied(400, "sql_rejected"), []]],
  ["live-db", "query", { sql: "SELECT slow" }, [denied(504, "timeout"), ["SELECT slow"]]],
  ["schema-only", "query", { sql: "SELECT 1" }, [denied(403, "mode_forbidden"), []]],
  ["schema-only", "explain", { sql: "SELECT 1" }, [PLAN, []]],
];
test.each(gateCalls)("%s %s call %# answers as listed", async (mode, at, body, [answer, ran]) => {
  const r = await rig(25, mode);
  const got = await r.send(`/db/${r.token}/${at}`, say(body)).then(reply);
  expect<unknown>([got, r.sealed.count, r.db.executed]).toEqual([answer, 0, ran]);
});

afterAll(() => rm(CACHE_DIR, { recursive: true, force: true }));

test("CONNECT terminates and meters an allowlisted host and refuses the rest", async () => {
  const [r, bare] = await Promise.all([rig(25, "live-db", CACHE_DIR), rig()]);
  const ca = await Bun.file((await ensureMitmCa(CACHE_DIR)).certPath).text();
  const headers = { ...POST.headers, "x-api-key": r.token };
  const viaProxy = (port: number, user: string, url: string): Promise<string> => {
    const proxy = `http://${user}:x@127.0.0.1:${port}`;
    const sent = fetch(url, { ...ask(HAIKU), proxy, tls: { ca }, headers });
    return sent.then((response) => response.text(), String);
  };
  const anthropic = "https://api.anthropic.com/v1/messages";
  expect(await viaProxy(r.gateway.port, r.token, anthropic)).toBe(A_JSON);
  const offRoot = "https://openrouter.ai/xyz/v1/chat/completions";
  expect(await viaProxy(r.gateway.port, r.token, offRoot)).toContain("mode_forbidden");
  expect(await viaProxy(r.gateway.port, r.token, "https://example.com/")).toContain("403");
  expect(await viaProxy(bare.gateway.port, bare.token, anthropic)).toContain("403");
  const sent = r.seen.map((request) => [request.url, request.headers.get("x-api-key")]);
  expect(sent).toEqual([[anthropic, "real-anthropic"]]);
  const ledger = await r.ledger();
  const facts = [usageRows(ledger.usageByModel), ledger.taintReasons];
  const taints = [blocked("openrouter POST /xyz/v1/chat/completions"), blocked("example.com:443")];
  expect<unknown>(facts).toEqual([[[HAIKU, 20, 5, 0, 0, 9, 1]], taints]);
  expect((await bare.ledger()).taintReasons).toEqual([blocked("api.anthropic.com:443")]);
  await rig(25, "live-db", CACHE_DIR);
  expect(await Bun.file((await ensureMitmCa(CACHE_DIR)).certPath).text()).toBe(ca);
});
