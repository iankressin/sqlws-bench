import type * as T from "../types.ts";
import { decodeJson, isJsonObject } from "./mcp-client.ts";

const MAX_STREAM_LINE_CHARS = 4 * 1024 * 1024;

type JsonObject = Readonly<Record<string, unknown>>;
type TokenBuckets = Omit<T.ModelTokenUsage, "requestCount">;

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

function count(source: unknown, key: string): number {
  const value = isJsonObject(source) ? source[key] : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function text(source: unknown, key: string): string | null {
  const value = isJsonObject(source) ? source[key] : undefined;
  return typeof value === "string" && value !== "" ? value : null;
}

// cache_creation_input_tokens totals both cache lifetimes, and cache_creation splits them.
function anthropicTokens(usage: unknown): TokenBuckets {
  const writes = isJsonObject(usage) ? usage["cache_creation"] : undefined;
  const oneHour = count(writes, "ephemeral_1h_input_tokens");
  return {
    uncachedInputTokens: count(usage, "input_tokens"),
    cacheReadTokens: count(usage, "cache_read_input_tokens"),
    cacheWriteTokens: Math.max(0, count(usage, "cache_creation_input_tokens") - oneHour),
    cacheWrite1hTokens: oneHour,
    reasoningTokens: count(usage, "reasoning_tokens"),
    outputTokens: count(usage, "output_tokens"),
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
    input: count(usage, "input_tokens"),
    cached: count(usage, "cached_input_tokens"),
    output: count(usage, "output_tokens"),
    reasoning: count(usage, "reasoning_output_tokens"),
  });
  return { key: `line:${line}`, model: presetModel, tokens };
};

export const geminiFrames: FrameReader = (event, _line, presetModel) => {
  const stats = event["stats"];
  if (event["type"] !== "result" || !isJsonObject(stats)) return null;
  const tokens = openAiTokens({
    input: count(stats, "input_tokens"),
    cached: count(stats, "cached"),
    output: count(stats, "output_tokens"),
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
  const reasoning = count(usage, "reasoning");
  return {
    key: `line:${line}`,
    model: text(message, "model") ?? presetModel,
    tokens: {
      uncachedInputTokens: count(usage, "input"),
      cacheReadTokens: count(usage, "cacheRead"),
      cacheWriteTokens: count(usage, "cacheWrite"),
      cacheWrite1hTokens: 0,
      reasoningTokens: reasoning,
      outputTokens: Math.max(0, count(usage, "output") - reasoning),
    },
  };
};

const NO_USAGE: T.ModelTokenUsage = {
  uncachedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  reasoningTokens: 0,
  outputTokens: 0,
  requestCount: 0,
};

// Model names come from agent-controlled stream output, so a plain object would let
// "__proto__" or "constructor" hit inherited members instead of own keys.
function sumFrames(frames: Iterable<UsageFrame>): T.UsageByModel {
  const totals = new Map<string, T.ModelTokenUsage>();
  for (const { model, tokens } of frames) {
    const prior = totals.get(model) ?? NO_USAGE;
    totals.set(model, {
      uncachedInputTokens: prior.uncachedInputTokens + tokens.uncachedInputTokens,
      cacheReadTokens: prior.cacheReadTokens + tokens.cacheReadTokens,
      cacheWriteTokens: prior.cacheWriteTokens + tokens.cacheWriteTokens,
      cacheWrite1hTokens: prior.cacheWrite1hTokens + tokens.cacheWrite1hTokens,
      reasoningTokens: prior.reasoningTokens + tokens.reasoningTokens,
      outputTokens: prior.outputTokens + tokens.outputTokens,
      requestCount: prior.requestCount + 1,
    });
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
    finish: (): T.UsageByModel | null => {
      take(pending + decoder.decode());
      return frames.size === 0 ? null : sumFrames(frames.values());
    },
  };
}
