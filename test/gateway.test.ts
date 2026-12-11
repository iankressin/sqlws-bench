import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { EXPLORATORY_EXEC_CAPS } from "../src/gateway/db-gate.ts";
import { ensureMitmCa } from "../src/gateway/mitm-ca.ts";
import { type GatewayServer, startGatewayServer, UPSTREAM_BASES } from "../src/gateway/server.ts";
import { createUsageParser } from "../src/gateway/sse-usage.ts";
import type * as T from "../src/types.ts";
import { isDbId, isTrialToken } from "../src/types.ts";

const NS_PER_MS = 1_000_000n;
const CACHE_DIR = path.join(import.meta.dir, "..", ".cache", `test-1b-gateway-${process.pid}`);
const SSE = "text/event-stream";
const JSON_BODY = "application/json";
const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const OPUS = "claude-opus-5-5";
const DATED = `${SONNET}-20261001`;
const PROVIDERS = ["anthropic", "openai", "xai", "moonshot", "openrouter", "gemini"];
const KEYS = Object.fromEntries(PROVIDERS.map((provider) => [provider, `real-${provider}`]));
const GEMINI_STREAM = `/v1beta/models/${SONNET}:streamGenerateContent?alt=sse`;
const GEMINI_9 = "/gemini/v1beta/models/gemini-9:generateContent";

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

const A_CRLF = (A_START + A_END).replaceAll("\n", "\r\n");
const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const ok = <V>(value: V): T.Result<V, never> => ({ ok: true, value });
const err = <E>(error: E): T.Result<never, E> => ({ ok: false, error });
const denied = (status: number, code: string): object => ({ status, body: { error: { code } } });
const blocked = (detail: string): T.TaintReason => ({ kind: "blocked_egress", detail });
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

function readUsage(body: string, chunkBytes: number): readonly unknown[] {
  const parser = createUsageParser(/^[[{]/.test(body) ? JSON_BODY : SSE);
  const bytes = encode(body);
  for (let at = 0; at < bytes.length; at += chunkBytes) {
    parser.push(bytes.subarray(at, at + chunkBytes));
  }
  const reading = parser.finish();
  return reading === null ? [] : usageRows({ [reading.model]: reading.usage });
}

function calls(ledger: T.TrialLedger): readonly unknown[] {
  return ledger.trajectory.map(({ offsetMs, endpoint, sql, execMs, rowCount, error }) => {
    return [offsetMs, endpoint, sql, execMs, rowCount, error?.code];
  });
}

const tally = (replies: readonly Reply[], status: number): number =>
  replies.filter((one) => one.status === status).length;

async function reply(response: Response): Promise<Reply> {
  return { status: response.status, body: await response.json() };
}

function cell(kind: "int" | "timestamp_utc" | "bytes", value: string): T.CanonicalValue {
  return { kind, value };
}

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

async function until(done: () => boolean): Promise<void> {
  while (!done()) await Bun.sleep(1);
}

const DB = brand(isDbId, "defog_academic");
const NO_LISTS = { tables: [], orderByKeys: [], literals: [], features: [] };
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

interface FakeDb {
  readonly adapter: T.DialectAdapter;
  readonly executed: string[];
  parsing: number;
  parseHold: Promise<unknown>;
  executeHold: Promise<unknown>;
}

function fakeDb(clock: { ms: number }): FakeDb {
  const db: FakeDb = {
    executed: [],
    parsing: 0,
    parseHold: Promise.resolve(),
    executeHold: Promise.resolve(),
    adapter: {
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
    },
  };
  return db;
}

const running: GatewayServer[] = [];
const base = { providerKeys: KEYS, execCaps: EXPLORATORY_EXEC_CAPS, upstreamBases: UPSTREAM_BASES };
let serial = 0;

async function rig(budget = 25, mode: T.AccessMode = "live-db", caDir: string | null = null) {
  serial += 1;
  const token = brand(isTrialToken, `trial_${serial.toString(16).padStart(32, "0")}`);
  const clock = { ms: 0, nowNs: (): bigint => BigInt(clock.ms) * NS_PER_MS };
  const db = fakeDb(clock);
  const seen: Request[] = [];
  const upstream = { reply: (): Response | Promise<Response> => anthropicJson(HAIKU) };
  const sealed = { count: 0, ...Promise.withResolvers<void>() };
  const fetchFake: T.FetchFn = async (request) => {
    seen.push(request);
    return upstream.reply();
  };
  const wire = { clock, dialects: () => db.adapter, fetch: fetchFake, mitmCacheDir: caDir };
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
  const post = (route: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + route, { method: "POST", headers, body: JSON.stringify(body) });
  const sql = (endpoint: string, text: string): Promise<Reply> =>
    post(`/db/${token}/${endpoint}`, { sql: text }).then(reply);
  const llm = (model: string) => post(`/llm/${token}/anthropic/v1/messages`, { model });
  const ledger = (answerFileSql: string | null = null): Promise<T.TrialLedger> =>
    gateway.finalizeTrial(token, { exitedAtNs: clock.nowNs(), answerFileSql });
  return { gateway, token, clock, db, seen, upstream, sealed, post, sql, llm, ledger, register };
}

afterEach(() => Promise.all(running.splice(0).map((gateway) => gateway.stop())));

describe("usage parser", () => {
  const rows: readonly (readonly [string, string, string, readonly number[]])[] = [
    ["Anthropic SSE", A_START + A_END, DATED, [12, 2048, 300, 0, 57]],
    ["Anthropic SSE with CRLF", A_CRLF, DATED, [12, 2048, 300, 0, 57]],
    ["OpenAI chat SSE", CHAT_SSE, "gpt-6.2-sol-2026-11-01", [400, 600, 0, 200, 100]],
    ["OpenAI chat SSE without usage", CHAT_SSE_BARE, "gpt-6.2-sol", [0, 0, 0, 0, 0]],
    ["xAI JSON with reasoning outside completion", XAI_JSON, "grok-4.7", [32, 0, 0, 94, 9]],
    ["Moonshot SSE with usage in the choice", MOONSHOT_SSE, "kimi-k3", [50, 0, 0, 0, 7]],
    ["OpenRouter JSON", OPENROUTER_JSON, "moonshotai/kimi-k3-β", [500, 200, 300, 0, 50]],
    ["OpenAI Responses SSE", RESPONSES_SSE, "gpt-6.2-sol", [500, 400, 0, 150, 100]],
    ["Gemini SSE", GEMINI_SSE, "gemini-4-neon", [60, 40, 0, 30, 20]],
    ["Gemini JSON array stream", GEMINI_ARRAY, "gemini-4-neon", [60, 40, 0, 30, 20]],
  ];
  for (const [name, body, model, counts] of rows) {
    test(`${name} reads the same whole and split at every byte`, () => {
      const expected = [[model, ...counts, 1]];
      expect([readUsage(body, Infinity), readUsage(body, 1)]).toEqual([expected, expected]);
    });
  }

  test("a body past the buffer cap or without a model yields no reading", () => {
    const padded = A_JSON.replace('"ok"', `"${"x".repeat(8 * 1024 * 1024)}"`);
    const refusal = '{"error":{"type":"overloaded_error"}}';
    expect([readUsage(padded, Infinity), readUsage(refusal, Infinity)]).toEqual([[], []]);
  });
});

describe("LLM proxy", () => {
  test("streams each chunk before upstream closes and meters every model", async () => {
    const r = await rig();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    r.upstream.reply = () => new Response(readable, { headers: { "content-type": SSE } });
    const pending = r.llm(SONNET);
    void writer.write(encode(A_START));
    const reader = (await pending).body?.getReader();
    const first = await reader?.read();
    expect(new TextDecoder().decode(first?.value)).toBe(A_START);
    void writer.write(encode(A_END)).then(() => writer.close());
    while ((await reader?.read())?.done === false);
    r.upstream.reply = () => anthropicJson(HAIKU);
    await (await r.llm(HAIKU)).text();
    await (await r.llm(HAIKU)).text();
    const haiku = [HAIKU, 40, 10, 0, 0, 18, 2];
    const metered = usageRows((await r.ledger()).usageByModel);
    expect(metered).toEqual([[DATED, 12, 2048, 300, 0, 57, 1], haiku]);
  });

  const wires: readonly (readonly [string, string, string, string])[] = [
    ["anthropic", "https://api.anthropic.com", "/v1/messages?beta=true", "x-api-key"],
    ["openai", "https://api.openai.com", "/v1/responses", "authorization"],
    ["xai", "https://api.x.ai", "/v1/chat/completions", "authorization"],
    ["moonshot", "https://api.moonshot.ai", "/v1/chat/completions", "authorization"],
    ["openrouter", "https://openrouter.ai/api", "/v1/chat/completions", "authorization"],
    ["gemini", "https://generativelanguage.googleapis.com", GEMINI_STREAM, "x-goog-api-key"],
  ];
  for (const [provider, base, rest, authHeader] of wires) {
    test(`${provider} upstream sees the W1 URL and only the real key`, async () => {
      const r = await rig();
      const bearer = `Bearer ${r.token}`;
      const sentinel = { "x-api-key": r.token, authorization: bearer, "x-goog-api-key": r.token };
      const keyed = `${rest}${rest.includes("?") ? "&" : "?"}key=${r.token}`;
      const route = `/llm/${r.token}/${provider}${keyed}`;
      await (await r.post(route, { model: SONNET }, { ...sentinel, "api-key": r.token })).text();
      const [sent] = r.seen;
      const realKey = `${authHeader === "authorization" ? "Bearer " : ""}real-${provider}`;
      expect([sent?.url, sent?.headers.get(authHeader)]).toEqual([base + rest, realKey]);
      expect(JSON.stringify([sent?.url, ...(sent?.headers ?? [])])).not.toContain(r.token);
      const body = JSON.stringify({ model: SONNET });
      expect([sent?.redirect, await sent?.text()]).toEqual(["manual", body]);
    });
  }

  const guarded: readonly (readonly [string, string, string, number, string | null])[] = [
    ["/anthropic/v1/messages", OPUS, SONNET, 403, `request for ${OPUS}`],
    [GEMINI_9, SONNET, SONNET, 403, "request for gemini-9"],
    ["/anthropic/v1/messages", SONNET, OPUS, 200, `response from ${OPUS}`],
    ["/anthropic/v1/messages", `models/${DATED}`, DATED, 200, null],
  ];
  for (const [route, asked, answered, status, detail] of guarded) {
    test(`the model guard answers ${status} to ${asked} on ${route} served by ${answered}`, async () => {
      const r = await rig();
      r.upstream.reply = () => anthropicJson(answered);
      const response = await r.post(`/llm/${r.token}${route}`, { model: asked });
      await response.text();
      const ledger = await r.ledger();
      const taints = detail === null ? [] : [{ kind: "unauthorized_model", detail }];
      const forwarded = status === 200 ? [answered] : [];
      const facts = [response.status, r.seen.length, Object.keys(ledger.usageByModel)];
      expect(facts).toEqual([status, forwarded.length, forwarded]);
      expect<unknown>([ledger.taintReasons, ledger.submission]).toEqual([taints, { kind: "none" }]);
    });
  }

  test("llmNetworkMs counts overlapping requests once and an unsealed exit takes the answer file", async () => {
    const r = await rig();
    const releases: (() => void)[] = [];
    r.upstream.reply = () =>
      new Promise((resolve) => releases.push(() => resolve(anthropicJson(SONNET))));
    const call = async (atMs: number): Promise<(doneAtMs: number) => Promise<void>> => {
      r.clock.ms = atMs;
      const index = releases.length;
      const response = r.llm(SONNET);
      await until(() => releases.length > index);
      return async (doneAtMs) => {
        r.clock.ms = doneAtMs;
        releases[index]?.();
        await (await response).text();
      };
    };
    const first = await call(10);
    const second = await call(30);
    await first(50);
    await second(70);
    await (
      await call(100)
    )(120);
    r.clock.ms = 200;
    const submission = { kind: "answer_file", sql: "SELECT 42" };
    const timing = { llmNetworkMs: 80, ttfqMs: 200, ttfsMs: null };
    expect(await r.ledger("SELECT 42")).toMatchObject({ ...timing, submission });
  });
});

describe("DB gate", () => {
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
    expect([tally(raced, 200), tally(raced, 409)]).toEqual([1, 4]);
    expect([raced[winner]?.body, r.sealed.count]).toEqual([ok({ sealedAtNs: "5000000000" }), 1]);
    r.clock.ms = 9_000;
    void writer.write(encode(A_END)).then(() => writer.close());
    await streaming.text();
    const late = ["submit", "query", "explain"].map((endpoint) => r.sql(endpoint, "SELECT 9"));
    for (const result of await Promise.all([...late, r.llm(SONNET).then(reply)])) {
      expect(result).toMatchObject(denied(409, "trial_sealed"));
    }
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

  test("renders rows, logs every call, and stops at the query budget", async () => {
    const r = await rig(2);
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
  });

  test("concurrent queries cannot overspend the budget", async () => {
    const r = await rig(2);
    r.db.executeHold = Bun.sleep(50);
    const replies = await Promise.all([1, 2, 3, 4].map((n) => r.sql("query", `SELECT ${n}`)));
    expect([tally(replies, 200), tally(replies, 429)]).toEqual([2, 2]);
  });

  test("schema-only mode blocks query and allows explain", async () => {
    const r = await rig(25, "schema-only");
    expect(await r.sql("query", "SELECT 1")).toMatchObject(denied(403, "mode_forbidden"));
    const plan = { planSummary: "Seq Scan on author", execMs: 1 };
    expect(await r.sql("explain", "SELECT 1")).toEqual({ status: 200, body: ok(plan) });
    expect(r.db.executed).toEqual([]);
  });

  const refusals: readonly (readonly [string, object, number, string])[] = [
    ["query", { q: "SELECT 1" }, 400, "bad_request"],
    ["drop", { sql: "SELECT 1" }, 400, "bad_request"],
    ["query", { sql: `SELECT ${"1".repeat(64 * 1024)}` }, 400, "bad_request"],
    ["query", { sql: "DROP TABLE author" }, 400, "sql_rejected"],
    ["submit", { sql: "DROP TABLE author" }, 400, "sql_rejected"],
    ["query", { sql: "SELECT slow" }, 504, "timeout"],
  ];
  for (const [row, [endpoint, body, status, code]] of refusals.entries()) {
    test(`refusal ${row} on ${endpoint} answers ${status} ${code} and does not seal`, async () => {
      const r = await rig();
      const refused = await r.post(`/db/${r.token}/${endpoint}`, body).then(reply);
      expect([refused, r.sealed.count]).toMatchObject([denied(status, code), 0]);
    });
  }
});

describe("CONNECT interception", () => {
  afterAll(() => rm(CACHE_DIR, { recursive: true, force: true }));

  test("terminates and meters an allowlisted host and refuses the rest", async () => {
    const r = await rig(25, "live-db", CACHE_DIR);
    const bare = await rig();
    const ca = await Bun.file((await ensureMitmCa(CACHE_DIR)).certPath).text();
    const headers = { "x-api-key": r.token };
    const viaProxy = (port: number, user: string, url: string): Promise<string> => {
      const proxy = `http://${user}:x@127.0.0.1:${port}`;
      const body = JSON.stringify({ model: HAIKU });
      const sent = fetch(url, { method: "POST", proxy, tls: { ca }, headers, body });
      return sent.then((response) => response.text(), String);
    };
    const anthropic = "https://api.anthropic.com/v1/messages";
    expect(await viaProxy(r.gateway.port, r.token, anthropic)).toBe(A_JSON);
    expect(await viaProxy(r.gateway.port, r.token, "https://example.com/")).toContain("403");
    expect(await viaProxy(bare.gateway.port, bare.token, anthropic)).toContain("403");
    const [sent] = r.seen;
    expect([sent?.url, sent?.headers.get("x-api-key")]).toEqual([anthropic, "real-anthropic"]);
    const ledger = await r.ledger();
    const facts = [usageRows(ledger.usageByModel), ledger.taintReasons];
    expect<unknown>(facts).toEqual([[[HAIKU, 20, 5, 0, 0, 9, 1]], [blocked("example.com:443")]]);
    expect((await bare.ledger()).taintReasons).toEqual([blocked("api.anthropic.com:443")]);
    await rig(25, "live-db", CACHE_DIR);
    expect(await Bun.file((await ensureMitmCa(CACHE_DIR)).certPath).text()).toBe(ca);
  });
});
