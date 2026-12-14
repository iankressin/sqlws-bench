import { decodeJson, isJsonObject, type JsonObject } from "../types/json.ts";
import {
  addTokenBuckets,
  NO_USAGE,
  type TokenBuckets,
  tokenCount,
  type ModelTokenUsage,
  type UsageByModel,
} from "../types/usage.ts";

const MAX_STREAM_LINE_CHARS = 4 * 1024 * 1024;

interface UsageFrame {
  readonly key: string;
  readonly model: string;
  readonly tokens: TokenBuckets;
}

export type FrameReader = (
  event: JsonObject,
  line: number,
  presetModel: string,
) => UsageFrame | null;

function text(source: unknown, key: string): string | null {
  const value = isJsonObject(source) ? source[key] : undefined;
  return typeof value === "string" && value !== "" ? value : null;
}

// cache_creation_input_tokens totals both cache lifetimes, and cache_creation splits them.
function anthropicTokens(usage: unknown): TokenBuckets {
  const writes = isJsonObject(usage) ? usage["cache_creation"] : undefined;
  const oneHour = tokenCount(writes, "ephemeral_1h_input_tokens");
  return {
    uncachedInputTokens: tokenCount(usage, "input_tokens"),
    cacheReadTokens: tokenCount(usage, "cache_read_input_tokens"),
    cacheWriteTokens: Math.max(0, tokenCount(usage, "cache_creation_input_tokens") - oneHour),
    cacheWrite1hTokens: oneHour,
    reasoningTokens: tokenCount(usage, "reasoning_tokens"),
    outputTokens: tokenCount(usage, "output_tokens"),
  };
}

// Claude Code repeats an assistant message once per content block, so frames dedupe on message id.
export const claudeFrames: FrameReader = (event, line, presetModel) => {
  const message = event["message"];
  if (event["type"] !== "assistant" || !isJsonObject(message)) return null;
  const key = text(message, "id") ?? `line:${line}`;
  const model = text(message, "model") ?? presetModel;
  return { key, model, tokens: anthropicTokens(message["usage"]) };
};

export const grokFrames: FrameReader = (event, line, presetModel) => {
  if (event["type"] !== "usage") return null;
  const key = text(event, "messageId") ?? `line:${line}`;
  return { key, model: presetModel, tokens: anthropicTokens(event["usage"]) };
};

interface OpenAiCounts {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
}

// OpenAI-style counts include cached input in input and reasoning in output.
function openAiTokens(counts: OpenAiCounts): TokenBuckets {
  return {
    uncachedInputTokens: Math.max(0, counts.input - counts.cached),
    cacheReadTokens: counts.cached,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    reasoningTokens: counts.reasoning,
    outputTokens: Math.max(0, counts.output - counts.reasoning),
  };
}

export const codexFrames: FrameReader = (event, line, presetModel) => {
  if (event["type"] !== "turn.completed") return null;
  const usage = event["usage"];
  const tokens = openAiTokens({
    input: tokenCount(usage, "input_tokens"),
    cached: tokenCount(usage, "cached_input_tokens"),
    output: tokenCount(usage, "output_tokens"),
    reasoning: tokenCount(usage, "reasoning_output_tokens"),
  });
  return { key: `line:${line}`, model: presetModel, tokens };
};

export const geminiFrames: FrameReader = (event, _line, presetModel) => {
  const stats = event["stats"];
  if (event["type"] !== "result" || !isJsonObject(stats)) return null;
  const tokens = openAiTokens({
    input: tokenCount(stats, "input_tokens"),
    cached: tokenCount(stats, "cached"),
    output: tokenCount(stats, "output_tokens"),
    reasoning: 0,
  });
  return { key: "result", model: presetModel, tokens };
};

// pi reports input without cache reads and counts reasoning inside output.
export const piFrames: FrameReader = (event, line, presetModel) => {
  const message = event["message"];
  if (event["type"] !== "message_end" || !isJsonObject(message)) return null;
  if (message["role"] !== "assistant") return null;
  const usage = message["usage"];
  const reasoning = tokenCount(usage, "reasoning");
  return {
    key: `line:${line}`,
    model: text(message, "model") ?? presetModel,
    tokens: {
      uncachedInputTokens: tokenCount(usage, "input"),
      cacheReadTokens: tokenCount(usage, "cacheRead"),
      cacheWriteTokens: tokenCount(usage, "cacheWrite"),
      cacheWrite1hTokens: 0,
      reasoningTokens: reasoning,
      outputTokens: Math.max(0, tokenCount(usage, "output") - reasoning),
    },
  };
};

// Model names come from agent-controlled stream output, so a plain object would let
// "__proto__" or "constructor" hit inherited members instead of own keys.
function sumFrames(frames: Iterable<UsageFrame>): UsageByModel {
  const totals = new Map<string, ModelTokenUsage>();
  for (const { model, tokens } of frames) {
    const prior = totals.get(model) ?? NO_USAGE;
    totals.set(model, addTokenBuckets(prior, { ...tokens, requestCount: 1 }));
  }
  return Object.fromEntries(totals);
}

export function createUsageReader(read: FrameReader, presetModel: string) {
  const decoder = new TextDecoder();
  const frames = new Map<string, UsageFrame>();
  let pending = "";
  let line = 0;
  const take = (raw: string): void => {
    line += 1;
    const decoded = decodeJson(raw);
    if (!decoded.ok || !isJsonObject(decoded.value)) return;
    const frame = read(decoded.value, line, presetModel);
    if (frame !== null) frames.set(frame.key, frame);
  };
  return {
    push: (chunk: Uint8Array): void => {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > MAX_STREAM_LINE_CHARS) pending = "";
      for (const raw of lines) take(raw);
    },
    finish: (): UsageByModel | null => {
      take(pending + decoder.decode());
      return frames.size === 0 ? null : sumFrames(frames.values());
    },
  };
}
