import type { ModelTokenUsage } from "../types.ts";
import { isJsonObject } from "./json.ts";

export type TokenBuckets = Omit<ModelTokenUsage, "requestCount">;

// Providers echo dated snapshot ids such as claude-haiku-4-5-20251001 or gpt-5-2025-08-07.
export const SNAPSHOT_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

export const NO_USAGE: ModelTokenUsage = {
  uncachedInputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheWrite1hTokens: 0,
  reasoningTokens: 0,
  outputTokens: 0,
  requestCount: 0,
};

export function tokenCount(source: unknown, key: string): number {
  const value = isJsonObject(source) ? source[key] : undefined;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function addTokenBuckets(prior: ModelTokenUsage, next: ModelTokenUsage): ModelTokenUsage {
  return {
    uncachedInputTokens: prior.uncachedInputTokens + next.uncachedInputTokens,
    cacheReadTokens: prior.cacheReadTokens + next.cacheReadTokens,
    cacheWriteTokens: prior.cacheWriteTokens + next.cacheWriteTokens,
    cacheWrite1hTokens: prior.cacheWrite1hTokens + next.cacheWrite1hTokens,
    reasoningTokens: prior.reasoningTokens + next.reasoningTokens,
    outputTokens: prior.outputTokens + next.outputTokens,
    requestCount: prior.requestCount + next.requestCount,
  };
}
