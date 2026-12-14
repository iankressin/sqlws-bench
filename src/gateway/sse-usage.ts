import type { ModelTokenUsage, Result } from "../types.ts";

const MAX_BUFFERED_CHARS = 8 * 1024 * 1024;
const EVENT_STREAM = "text/event-stream";
const DATA_FIELD = "data:";
const EVENT_END = /\r?\n\r?\n/;

type JsonRecord = Readonly<Record<string, unknown>>;
type Buckets = Omit<ModelTokenUsage, "requestCount">;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodeJson(text: string): Result<unknown, string> {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function child(record: JsonRecord | null, key: string): JsonRecord | null {
  const value = record?.[key];
  return isRecord(value) ? value : null;
}

function count(record: JsonRecord | null, key: string): number {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

interface WireFamily {
  readonly locate: (event: JsonRecord) => { readonly model: unknown; readonly usage: unknown };
  readonly buckets: (usage: JsonRecord) => Buckets;
}

const ANTHROPIC: WireFamily = {
  // message_start nests model and usage under message. message_delta and plain JSON do not.
  locate: (event) => {
    const message = child(event, "message") ?? event;
    return { model: message["model"], usage: message["usage"] };
  },
  // input_tokens already excludes cache reads and writes, and thinking is billed inside output.
  // cache_creation_input_tokens totals both cache lifetimes, and cache_creation splits them.
  buckets: (usage) => {
    const oneHour = count(child(usage, "cache_creation"), "ephemeral_1h_input_tokens");
    return {
      uncachedInputTokens: count(usage, "input_tokens"),
      cacheReadTokens: count(usage, "cache_read_input_tokens"),
      cacheWriteTokens: Math.max(0, count(usage, "cache_creation_input_tokens") - oneHour),
      cacheWrite1hTokens: oneHour,
      reasoningTokens: 0,
      outputTokens: count(usage, "output_tokens"),
    };
  },
};

const GEMINI: WireFamily = {
  locate: (event) => ({ model: event["modelVersion"], usage: event["usageMetadata"] }),
  // promptTokenCount includes cached content, and candidatesTokenCount excludes thoughts.
  buckets: (usage) => {
    const cacheRead = count(usage, "cachedContentTokenCount");
    const prompt = count(usage, "promptTokenCount") + count(usage, "toolUsePromptTokenCount");
    return {
      uncachedInputTokens: Math.max(0, prompt - cacheRead),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
      reasoningTokens: count(usage, "thoughtsTokenCount"),
      outputTokens: count(usage, "candidatesTokenCount"),
    };
  },
};

function firstChoiceUsage(root: JsonRecord): unknown {
  const choices = root["choices"];
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  return isRecord(first) ? first["usage"] : undefined;
}

const OPENAI: WireFamily = {
  // Responses events wrap the response object, and Moonshot streams usage inside the last choice.
  locate: (event) => {
    const root = child(event, "response") ?? event;
    return { model: root["model"], usage: root["usage"] ?? firstChoiceUsage(root) };
  },
  buckets: (usage) => {
    const input = count(usage, "prompt_tokens") + count(usage, "input_tokens");
    const completion = count(usage, "completion_tokens") + count(usage, "output_tokens");
    const inputDetails =
      child(usage, "prompt_tokens_details") ?? child(usage, "input_tokens_details");
    const outputDetails =
      child(usage, "completion_tokens_details") ?? child(usage, "output_tokens_details");
    const cacheRead = count(inputDetails, "cached_tokens");
    const cacheWrite = count(inputDetails, "cache_write_tokens");
    const reasoning = count(outputDetails, "reasoning_tokens");
    // OpenAI counts reasoning inside completion_tokens and xAI outside it. total_tokens shows which.
    const reasoningIsSeparate = count(usage, "total_tokens") === input + completion + reasoning;
    return {
      uncachedInputTokens: Math.max(0, input - cacheRead - cacheWrite),
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      cacheWrite1hTokens: 0,
      reasoningTokens: reasoning,
      outputTokens: reasoningIsSeparate ? completion : Math.max(0, completion - reasoning),
    };
  },
};

// The response shape picks the family, so a compatibility endpoint on any provider still meters.
function familyOf(event: JsonRecord): WireFamily {
  const type = event["type"];
  if (typeof type === "string" && type.startsWith("message")) return ANTHROPIC;
  if ("usageMetadata" in event || "modelVersion" in event) return GEMINI;
  return OPENAI;
}

export interface UsageReading {
  readonly model: string;
  readonly usage: ModelTokenUsage;
}

interface UsageParser {
  push(chunk: Uint8Array): void;
  finish(): UsageReading | null;
}

export function createUsageParser(contentType: string | null): UsageParser {
  const isEventStream = contentType !== null && contentType.includes(EVENT_STREAM);
  const decoder = new TextDecoder();
  let pending = "";
  let eventData: string[] = [];
  let overflowed = false;
  let model: string | null = null;
  let usage: JsonRecord = {};
  let family = OPENAI;

  function absorb(value: unknown): void {
    if (!isRecord(value)) return;
    const matched = familyOf(value);
    const found = matched.locate(value);
    if (typeof found.model === "string" && found.model !== "") model = found.model;
    if (!isRecord(found.usage)) return;
    // Anthropic splits usage across message_start and message_delta, so later fields override.
    usage = { ...usage, ...found.usage };
    family = matched;
  }

  function absorbText(text: string): void {
    const decoded = decodeJson(text);
    if (!decoded.ok) return;
    const values: readonly unknown[] = Array.isArray(decoded.value)
      ? decoded.value
      : [decoded.value];
    for (const value of values) absorb(value);
  }

  function takeLine(rawLine: string): void {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith(DATA_FIELD)) {
      eventData.push(line.slice(DATA_FIELD.length));
    } else if (line === "" && eventData.length > 0) {
      absorbText(eventData.join("\n"));
      eventData = [];
    }
  }

  return {
    push(chunk) {
      if (overflowed) return;
      pending += decoder.decode(chunk, { stream: true });
      if (isEventStream) {
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) takeLine(line);
      }
      if (pending.length > MAX_BUFFERED_CHARS) {
        overflowed = true;
        pending = "";
      }
    },
    finish() {
      if (!overflowed && isEventStream) {
        takeLine(pending + decoder.decode());
        takeLine("");
      } else if (!overflowed) {
        absorbText(pending + decoder.decode());
      }
      if (model === null) return null;
      return { model, usage: { ...family.buckets(usage), requestCount: 1 } };
    },
  };
}

// include_usage adds one chunk whose choices are always empty and whose usage covers the request.
function isUsageChunk(event: string): boolean {
  const data = event
    .split("\n")
    .filter((line) => line.startsWith(DATA_FIELD))
    .map((line) => line.slice(DATA_FIELD.length));
  const chunk = decodeJson(data.join("\n"));
  if (!chunk.ok || !isRecord(chunk.value)) return false;
  const { choices, usage } = chunk.value;
  return Array.isArray(choices) && choices.length === 0 && isRecord(usage);
}

// Relays each whole event except the usage chunk, holding back only the event still arriving.
export function usageChunkFilter(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  const relay = (event: string, out: TransformStreamDefaultController<Uint8Array>): void => {
    if (event !== "" && !isUsageChunk(event)) out.enqueue(encoder.encode(event));
  };
  return new TransformStream({
    transform(chunk, out) {
      pending += decoder.decode(chunk, { stream: true });
      for (let end = EVENT_END.exec(pending); end !== null; end = EVENT_END.exec(pending)) {
        const cut = end.index + end[0].length;
        relay(pending.slice(0, cut), out);
        pending = pending.slice(cut);
      }
      // An event too long to hold passes unread, as the usage parser gives up on it too.
      if (pending.length > MAX_BUFFERED_CHARS) {
        out.enqueue(encoder.encode(pending));
        pending = "";
      }
    },
    flush(out) {
      relay(pending + decoder.decode(), out);
    },
  });
}
