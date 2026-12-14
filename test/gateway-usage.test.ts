import { expect, test } from "bun:test";
import { computeCostUsd, parsePricingToml } from "../src/config.ts";
import { createWireMeter, proxyLlmRequest, readWireMeter } from "../src/gateway/llm-proxy.ts";
import { UPSTREAM_BASES } from "../src/gateway/server.ts";
import type { ProviderId } from "../src/types/gateway.ts";
import type { FetchFn } from "../src/types/ports.ts";
import { isJsonObject } from "../src/types/json.ts";

const MODEL = "gpt-6.2-sol";
const CHAT = "/v1/chat/completions";
const USAGE = {
  prompt_tokens: 1000,
  completion_tokens: 300,
  total_tokens: 1300,
  prompt_tokens_details: { cached_tokens: 600 },
};
const METERED = {
  [MODEL]: {
    uncachedInputTokens: 400,
    cacheReadTokens: 600,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: 0,
    outputTokens: 300,
    requestCount: 1,
  },
};
const DELTA = { index: 0, delta: { content: "SELECT 'café 日本'" } };
const CHUNK = { object: "chat.completion.chunk", model: MODEL, choices: [DELTA] };
// With include_usage on, every chunk before the usage chunk carries a null usage.
const NULLED = { ...CHUNK, usage: null };
const USAGE_CHUNK = { ...CHUNK, choices: [], usage: USAGE };
const ROUTER_USAGE = { ...CHUNK, choices: [{ index: 0, delta: {} }], usage: USAGE };
const COMPLETION = { object: "chat.completion", model: MODEL, choices: [], usage: USAGE };
const UNSTREAMED = { model: MODEL };
const STREAM = { ...UNSTREAMED, stream: true };
const OPTED_IN = { ...STREAM, stream_options: { include_usage: true } };

const sse = (...chunks: readonly object[]): string =>
  [...chunks.map((chunk) => JSON.stringify(chunk)), "[DONE]"].map((d) => `data: ${d}\n\n`).join("");

function inPieces(text: string, step: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      for (let at = 0; at < bytes.length; at += step) {
        controller.enqueue(bytes.subarray(at, at + step));
      }
      controller.close();
    },
  });
}

// Streams usage as each provider documents it: OpenRouter always, in a chunk that keeps one
// choice, and the others only when include_usage is true, in a chunk with no choices.
async function answer(request: Request, step: number): Promise<Response> {
  const sent: unknown = await request.json();
  const body = isJsonObject(sent) ? sent : {};
  if (body["stream"] !== true) return Response.json(COMPLETION);
  const options = body["stream_options"];
  const asked = isJsonObject(options) && options["include_usage"] === true;
  const chunks: object[] = [asked ? NULLED : CHUNK];
  if (request.url.startsWith(UPSTREAM_BASES.openrouter)) chunks.push(ROUTER_USAGE);
  else if (asked) chunks.push(USAGE_CHUNK);
  const headers = { "content-type": "text/event-stream" };
  return new Response(inPieces(sse(...chunks), step), { headers });
}

type Row = readonly [label: string, ProviderId, sent: object, forwarded: object, shown: string];

// The client sees the stream it asked for, with no usage chunk it did not request.
const rows: readonly Row[] = [
  ["openai streams without the flag", "openai", STREAM, OPTED_IN, sse(NULLED)],
  ["xai streams without the flag", "xai", STREAM, OPTED_IN, sse(NULLED)],
  ["moonshot streams without the flag", "moonshot", STREAM, OPTED_IN, sse(NULLED)],
  ["a client asks for usage", "openai", OPTED_IN, OPTED_IN, sse(NULLED, USAGE_CHUNK)],
  [
    "a client turns usage off",
    "xai",
    { ...STREAM, stream_options: { include_usage: false } },
    OPTED_IN,
    sse(NULLED),
  ],
  [
    "a client sets another stream option",
    "moonshot",
    { ...STREAM, stream_options: { include_obfuscation: false } },
    { ...STREAM, stream_options: { include_obfuscation: false, include_usage: true } },
    sse(NULLED),
  ],
  ["openrouter always streams usage", "openrouter", STREAM, STREAM, sse(CHUNK, ROUTER_USAGE)],
  ["a call is not streamed", "openai", UNSTREAMED, UNSTREAMED, JSON.stringify(COMPLETION)],
];

for (const [label, provider, sent, forwarded, shown] of rows) {
  for (const step of [Infinity, 1]) {
    test(`${label}, upstream bytes in pieces of ${step}`, async () => {
      const seen: string[] = [];
      const fetch: FetchFn = async (request) => {
        seen.push(await request.clone().text());
        return answer(request, step);
      };
      const meter = createWireMeter();
      const deps = {
        clock: { nowNs: () => 0n },
        fetch,
        providerKeys: { [provider]: `real-${provider}` },
        upstreamBases: UPSTREAM_BASES,
      };
      const request = new Request(`http://gateway.test${CHAT}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(sent),
      });
      const call = {
        request,
        provider,
        upstreamUrl: new URL(UPSTREAM_BASES[provider] + CHAT),
        allowedModels: [MODEL],
        meter,
        revoked: new AbortController().signal,
      };
      const relayed = await (await proxyLlmRequest(deps, call)).text();
      const { usageByModel, taintReasons } = readWireMeter(meter, 1n);
      const facts = [seen, relayed, usageByModel, taintReasons];
      expect(facts).toEqual([[JSON.stringify(forwarded)], shown, METERED, []]);
    });
  }
}

// Anthropic bills a one-hour cache write at twice the input rate and a 5-minute one at 1.25x.
test("one-hour cache writes are metered apart from 5-minute ones and priced at their own rate", async () => {
  const model = "claude-sonnet-4-6";
  const pricing = parsePricingToml(
    await Bun.file(new URL("../pricing.toml", import.meta.url)).text(),
  );
  const half = 500_000;
  const writes = { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: half };
  const usage = { input_tokens: 0, cache_creation_input_tokens: half, cache_creation: writes };
  const start = { type: "message_start", message: { id: "msg_1", model, usage } };
  const fetch: FetchFn = () =>
    Promise.resolve(new Response(sse(start), { headers: { "content-type": "text/event-stream" } }));
  const anthropic = { kind: "api_key", key: "real" } as const;
  const deps = { clock: { nowNs: () => 0n }, fetch, providerKeys: { anthropic } };
  const meter = createWireMeter();
  const upstreamUrl = new URL(`${UPSTREAM_BASES.anthropic}/v1/messages`);
  for (const _call of [1, 2]) {
    const request = new Request("http://gateway.test/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, stream: true }),
    });
    const call = { request, provider: "anthropic" as const, upstreamUrl, allowedModels: [model] };
    const revoked = new AbortController().signal;
    const response = await proxyLlmRequest(
      { ...deps, upstreamBases: UPSTREAM_BASES },
      { ...call, meter, revoked },
    );
    await response.text();
  }
  const { usageByModel, taintReasons } = readWireMeter(meter, 1n);
  expect(taintReasons).toEqual([]);
  expect(usageByModel[model]).toMatchObject({ cacheWriteTokens: 0, cacheWrite1hTokens: 2 * half });
  expect(computeCostUsd(usageByModel, pricing)).toEqual({ kind: "priced", usd: 6 });
});
