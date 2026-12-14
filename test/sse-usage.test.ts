import { expect, test } from "bun:test";
import { createUsageParser } from "../src/gateway/sse-usage.ts";
import type { UsageByModel } from "../src/types/usage.ts";

const SSE = "text/event-stream";
const JSON_BODY = "application/json";
const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const DATED = `${SONNET}-20261001`;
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

const BAD_COUNTS = `{"type":"message","model":"${HAIKU}","content":[],"usage":{"input_tokens":-5,"cache_read_input_tokens":"7","output_tokens":3}}`;
const A_CRLF = (A_START + A_END).replaceAll("\n", "\r\n");
const encode = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

function usageRows(byModel: UsageByModel): readonly (readonly (string | number)[])[] {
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
  ["A negative or text count as zero", BAD_COUNTS, [[HAIKU, 0, 0, 0, 0, 3, 1]]],
];
test.each(rows)("%s reads the same whole and split at every byte", (_, body, expected) => {
  expect([readUsage(body, Infinity), readUsage(body, 1)]).toEqual([expected, expected]);
});
