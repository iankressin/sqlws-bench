import type { AnthropicCredential, ProviderId, ProviderKeys } from "../types/gateway.ts";

type HeaderPair = readonly [name: string, value: string];

const OAUTH_BETA = "oauth-2025-04-20";

// Beside the operator's key, these would let the sandbox pick the account, project or session a
// call runs under, so the gateway forwards none of them.
export const ACCOUNT_HEADERS = [
  "openai-organization",
  "openai-project",
  "x-goog-user-project",
  "anthropic-workspace-id",
  "cookie",
];

const bearer = (key: string): HeaderPair => ["authorization", `Bearer ${key}`];
const KEY_HEADER: Readonly<Record<Exclude<ProviderId, "anthropic">, (key: string) => HeaderPair>> =
  {
    gemini: (key) => ["x-goog-api-key", key],
    openai: bearer,
    xai: bearer,
    moonshot: bearer,
    openrouter: bearer,
  };

// anthropic-beta holds a comma-separated list, and Anthropic serves a subscription token only to a
// request that lists the OAuth beta.
function withOauthBeta(sent: string | null): string {
  const betas = (sent ?? "").split(",").map((beta) => beta.trim());
  return [...new Set([...betas.filter((beta) => beta !== ""), OAUTH_BETA])].join(",");
}

function anthropicAuth(credential: AnthropicCredential, sent: Headers): readonly HeaderPair[] {
  switch (credential.kind) {
    case "api_key":
      return [["x-api-key", credential.key]];
    case "subscription":
      return [
        bearer(credential.token),
        ["anthropic-beta", withOauthBeta(sent.get("anthropic-beta"))],
      ];
  }
}

// Returns the headers that carry the operator's credential upstream, or null when it holds none.
export function upstreamAuth(
  keys: ProviderKeys,
  provider: ProviderId,
  sent: Headers,
): readonly HeaderPair[] | null {
  if (provider === "anthropic") {
    return keys.anthropic === undefined ? null : anthropicAuth(keys.anthropic, sent);
  }
  const key = keys[provider];
  return key === undefined ? null : [KEY_HEADER[provider](key)];
}
