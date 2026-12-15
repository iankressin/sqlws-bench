import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { EXPLORATORY_EXEC_CAPS, MAX_SQL_BODY_BYTES } from "../src/gateway/db-gate.ts";
import {
  type GatewayServer,
  REQUEST_IDLE_TIMEOUT_S,
  startGatewayServer,
  UPSTREAM_BASES,
} from "../src/gateway/server.ts";
import { runGateClient } from "../src/sandbox/gate-client.ts";
import { isDbId, isTrialToken } from "../src/types/ids.ts";
import type { DialectAdapter } from "../src/types/dialect.ts";
import type { ProviderKeys } from "../src/types/gateway.ts";

const SONNET = "claude-sonnet-5-5";
const JSON_TYPE = "application/json";
const MS_PER_S = 1_000;
const NS_PER_MS = 1_000_000;
const CLOSE_SLACK_MS = 1_500;
const PROMPT_REPLY_MS = 2_000;
const REPLY_SETTLE_MS = 300;
const BOUND_MS = REQUEST_IDLE_TIMEOUT_S * MS_PER_S + CLOSE_SLACK_MS;
const SILENCE_MS = REQUEST_IDLE_TIMEOUT_S * MS_PER_S + 500;
const A_JSON = `{"type":"message","model":"${SONNET}","content":[],"usage":{"input_tokens":20,"output_tokens":9}}`;
const OAUTH_BETA = "oauth-2025-04-20";
const CREDENTIALS = {
  "an API key": { anthropic: { kind: "api_key", key: "real-anthropic" } },
  "a subscription token": { anthropic: { kind: "subscription", token: "real-oauth" } },
} as const;

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const unused = (): Promise<never> => Promise.reject(new Error("the gateway must not call this"));
const ADAPTER: DialectAdapter = {
  dialect: "postgres",
  parseAndValidateSelect: () =>
    Promise.resolve({ ok: false, error: { reason: "writes_or_locks", message: "test parser" } }),
  executeReadOnly: unused,
  explainOnly: unused,
  introspectSchema: unused,
  profileEfficiency: unused,
  evalOnSyntheticInstance: unused,
  close: () => Promise.resolve(),
};
const SELECT_AST = {
  tables: [],
  orderByKeys: [],
  hasLimit: false,
  literals: [],
  features: [],
  environmentReads: [],
};
const CRASHING: DialectAdapter = {
  ...ADAPTER,
  parseAndValidateSelect: () => Promise.resolve({ ok: true, value: SELECT_AST }),
  executeReadOnly: () => Promise.reject(new Error("adapter crashed")),
};

const running: GatewayServer[] = [];
let serial = 0;
afterEach(() => Promise.all(running.splice(0).map((gateway) => gateway.stop())));

async function rig(
  upstream: (sent: Request) => Response,
  adapter = ADAPTER,
  providerKeys: ProviderKeys = CREDENTIALS["an API key"],
) {
  serial += 1;
  const token = brand(isTrialToken, `trial_${serial.toString(16).padStart(32, "f")}`);
  const gateway = await startGatewayServer({
    clock: { nowNs: () => 0n },
    fetch: (sent) => Promise.resolve(upstream(sent)),
    dialects: () => adapter,
    providerKeys,
    execCaps: EXPLORATORY_EXEC_CAPS,
    upstreamBases: UPSTREAM_BASES,
    mitmCacheDir: null,
  });
  running.push(gateway);
  const registration = {
    token,
    dbId: brand(isDbId, "defog_academic"),
    dialect: "postgres",
    allowedModels: [SONNET],
    accessMode: "live-db",
    queryBudget: 5,
  } as const;
  gateway.registerTrial(registration, () => undefined);
  const llm = (headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${gateway.port}/llm/${token}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token, ...headers },
      body: JSON.stringify({ model: SONNET }),
    });
  const db = (body: string): Promise<unknown> =>
    fetch(`http://127.0.0.1:${gateway.port}/db/${token}/query`, { method: "POST", body })
      .then((response) => response.json())
      .then((reply: unknown) => reply);
  return { gateway, token, llm, db };
}

// Resolves with the gateway's status line, "closed silently", or "open" when waitMs passes first.
function rawExchange(port: number, sent: string, waitMs: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(sent));
    const settle = (outcome: string): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => settle("open"), waitMs);
    let answered = "";
    socket.on("data", (chunk: Buffer) => {
      answered += chunk.toString("latin1");
      const [statusLine] = answered.split("\r\n");
      if (answered.includes("\r\n") && statusLine !== undefined) settle(statusLine);
    });
    socket.on("close", () => settle("closed silently"));
  });
}

// Sends followUp once the first reply has arrived. Resolves with that reply's status line and
// whether the gateway closed the socket within waitMs of the follow-up.
function keepAliveExchange(port: number, first: string, followUp: string, waitMs: number) {
  return new Promise<string>((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(first));
    let statusLine = "no reply";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (state: string): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(`${statusLine}, then ${state}`);
    };
    socket.on("data", (chunk: Buffer) => {
      if (statusLine !== "no reply") return;
      statusLine = chunk.toString("latin1").split("\r\n", 1)[0] ?? "";
      setTimeout(() => {
        socket.write(followUp);
        timer = setTimeout(() => settle("open"), waitMs);
      }, REPLY_SETTLE_MS);
    });
    socket.on("close", () => settle("closed"));
  });
}

const silentStream = (): Response => {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      await Bun.sleep(SILENCE_MS);
      controller.enqueue(new TextEncoder().encode(A_JSON));
      controller.close();
    },
  });
  return new Response(body, { headers: { "content-type": "application/json" } });
};

test(
  "the idle bound closes stalled and idle sockets but spares a pending trial response",
  async () => {
    const slow = await rig(silentStream);
    const quick = await rig(() => new Response(A_JSON, { headers: { "content-type": JSON_TYPE } }));
    const halfDb = (token: string): string =>
      `POST /db/${token}/query HTTP/1.1\r\nHost: gateway\r\nContent-Length: 100\r\n\r\n{"sql":`;
    const body = JSON.stringify({ model: SONNET });
    const llmHead = `POST /llm/${quick.token}/anthropic/v1/messages HTTP/1.1\r\nHost: gateway\r\n`;
    const llm = `${llmHead}Content-Type: ${JSON_TYPE}\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const unknown = "GET /db/trial_unknown/query HTTP/1.1\r\nHost: gateway\r\n\r\n";
    const startNs = Bun.nanoseconds();
    const streamed = slow.llm().then((response) => response.text());
    const sockets = await Promise.all([
      rawExchange(slow.gateway.port, halfDb(slow.token), BOUND_MS),
      keepAliveExchange(quick.gateway.port, unknown, "", BOUND_MS),
      keepAliveExchange(quick.gateway.port, llm, "", BOUND_MS),
      keepAliveExchange(quick.gateway.port, llm, halfDb(quick.token), BOUND_MS),
    ]);
    expect(sockets).toEqual([
      "closed silently",
      "HTTP/1.1 404 Not Found, then closed",
      "HTTP/1.1 200 OK, then closed",
      "HTTP/1.1 200 OK, then closed",
    ]);
    expect(await streamed).toBe(A_JSON);
    expect((Bun.nanoseconds() - startNs) / NS_PER_MS).toBeGreaterThanOrEqual(SILENCE_MS);
  },
  { timeout: 4 * SILENCE_MS },
);

test("the DB gate refuses a body over its cap without waiting for the rest", async () => {
  const { gateway, token, db } = await rig(() => new Response(null));
  const padded = (bytes: number): string => '{"sql":"SELECT 1"}'.padEnd(bytes, " ");
  const message: unknown = expect.any(String);
  const failed = (code: string) => ({ ok: false, error: { code, message } });
  expect(await db(padded(MAX_SQL_BODY_BYTES))).toEqual(failed("sql_rejected"));
  expect(await db(padded(MAX_SQL_BODY_BYTES + 1))).toEqual(failed("bad_request"));
  const head = `POST /db/${token}/query HTTP/1.1\r\nHost: gateway\r\n`;
  const declared = `${head}Content-Length: ${MAX_SQL_BODY_BYTES + 1}\r\n\r\n{"sql":`;
  const oversized = padded(MAX_SQL_BODY_BYTES + 1);
  const chunked = `${head}Transfer-Encoding: chunked\r\n\r\n${oversized.length.toString(16)}\r\n${oversized}\r\n`;
  const replies = await Promise.all(
    [declared, chunked].map((sent) => rawExchange(gateway.port, sent, PROMPT_REPLY_MS)),
  );
  expect(replies).toEqual(["HTTP/1.1 400 Bad Request", "HTTP/1.1 400 Bad Request"]);
});

test("a gateway fault reaches the agent's gate client as gateway_fault, not db_error", async () => {
  const { gateway, token } = await rig(() => new Response(null), CRASHING);
  const out: string[] = [];
  const code = await runGateClient({
    argv: ["query", "SELECT 1"],
    gateUrl: `http://127.0.0.1:${gateway.port}`,
    token,
    fetch: (request) => fetch(request),
    readFile: unused,
    write: (text) => void out.push(text),
  });
  const said = "sqlbench: gateway_fault: Gateway fault: adapter crashed\n";
  expect([code, out.join("")]).toEqual([1, said]);
});

test.each(Object.entries(CREDENTIALS))(
  "under %s, the LLM proxy forwards only allowlisted upstream response headers",
  async (_, keys) => {
    const kept = {
      "content-type": JSON_TYPE,
      "request-id": "req_011",
      "x-request-id": "req_022",
      "anthropic-ratelimit-requests-remaining": "49",
      "anthropic-ratelimit-unified-status": "allowed",
      "x-ratelimit-remaining-tokens": "9000",
      "retry-after": "3",
      "retry-after-ms": "3000",
      "x-should-retry": "true",
    };
    const dropped = {
      "openai-organization": "acme-operator-org",
      "openai-project": "proj_operator",
      "anthropic-organization-id": "4f6c0a1e-58a2-4d1b-9c3e-2b7f1d9e8a01",
      "set-cookie": "__cf_bm=operator-cookie; path=/; HttpOnly",
      "cf-ray": "8f00aa11bb22-SJC",
      "openai-processing-ms": "120",
    };
    const { llm } = await rig(
      () => new Response(A_JSON, { headers: { ...kept, ...dropped } }),
      ADAPTER,
      keys,
    );
    const response = await llm();
    const framing = new Set(["date", "content-length", "transfer-encoding", "connection"]);
    const seen = [...response.headers].filter(([name]) => !framing.has(name));
    expect(Object.fromEntries(seen)).toEqual(kept);
    expect(await response.text()).toBe(A_JSON);
  },
);

test.each([
  [null, OAUTH_BETA],
  [
    "claude-code-20250219, interleaved-thinking-2025-05-14",
    `claude-code-20250219,interleaved-thinking-2025-05-14,${OAUTH_BETA}`,
  ],
  [`${OAUTH_BETA},claude-code-20250219`, `${OAUTH_BETA},claude-code-20250219`],
] as const)(
  "a subscription call with anthropic-beta %p goes upstream as a bearer with %p",
  async (sent, merged) => {
    const seen: Request[] = [];
    const answer = (request: Request): Response => {
      seen.push(request);
      return new Response(A_JSON, { headers: { "content-type": JSON_TYPE } });
    };
    const { gateway, token, llm } = await rig(answer, ADAPTER, CREDENTIALS["a subscription token"]);
    expect((await llm(sent === null ? {} : { "anthropic-beta": sent })).status).toBe(200);
    const profile = `http://127.0.0.1:${gateway.port}/llm/${token}/anthropic/api/oauth/profile`;
    const account = await fetch(profile, { headers: { authorization: `Bearer ${token}` } });
    const [upstream] = seen;
    const auth = ["authorization", "x-api-key", "anthropic-beta"].map((name) =>
      upstream?.headers.get(name),
    );
    expect([...auth, upstream?.redirect, seen.length, account.status]).toEqual([
      "Bearer real-oauth",
      null,
      merged,
      "manual",
      1,
      404,
    ]);
    expect(JSON.stringify([...(upstream?.headers ?? [])])).not.toContain(token);
  },
);
