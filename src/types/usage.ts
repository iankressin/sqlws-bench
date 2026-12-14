import { isJsonObject } from "./json.ts";

// The five token buckets are disjoint: outputTokens excludes reasoning and uncachedInputTokens
// excludes cache reads and writes, whatever the provider's own usage fields overlap.
export interface ModelTokenUsage {
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  // cacheWriteTokens counts 5-minute cache writes. One-hour writes cost more, so they count apart.
  readonly cacheWriteTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly reasoningTokens: number;
  readonly outputTokens: number;
  readonly requestCount: number;
}

export type UsageByModel = Readonly<Record<string, ModelTokenUsage>>;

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
