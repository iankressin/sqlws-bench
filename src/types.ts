export type AccessMode = "live-db" | "schema-only";
export type StatsProvenance = "wire_verified" | "cli_stream_unverified";
export type ProviderId = "anthropic" | "openai" | "xai" | "gemini" | "moonshot" | "openrouter";

export type Clock = { nowNs(): bigint };

export type FetchFn = (request: Request) => Promise<Response>;
