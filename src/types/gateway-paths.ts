import type { ProviderId } from "./gateway.ts";
import { isMember } from "./json.ts";
import { GATE_ENDPOINTS } from "./members.ts";
import type { GateEndpoint } from "./ledger.ts";

export type GatewayPath =
  | { readonly kind: "db"; readonly token: string; readonly endpoint: GateEndpoint | null }
  | {
      readonly kind: "llm";
      readonly token: string;
      readonly provider: string;
      readonly rest: string;
    };

const DB_PATH = /^\/db\/([^/]+)\/([^/]+)$/;
const LLM_PATH = /^\/llm\/([^/]+)\/([^/]+)(\/.*)?$/;

export function gatePath(token: string, endpoint: GateEndpoint): string {
  return `/db/${encodeURIComponent(token)}/${endpoint}`;
}

// rest is the provider's own path below its base URL, such as /v1/messages.
export function llmPath(token: string, provider: ProviderId, rest = ""): string {
  return `/llm/${encodeURIComponent(token)}/${provider}${rest}`;
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function parseGatewayPath(pathname: string): GatewayPath | null {
  const db = DB_PATH.exec(pathname);
  if (db !== null) {
    const [, raw = "", endpoint = ""] = db;
    const token = decodeSegment(raw);
    if (token === null) return null;
    return { kind: "db", token, endpoint: isMember(GATE_ENDPOINTS, endpoint) ? endpoint : null };
  }
  const llm = LLM_PATH.exec(pathname);
  const token = decodeSegment(llm?.[1] ?? "");
  if (llm === null || token === null) return null;
  const [, , provider = "", rest = ""] = llm;
  return { kind: "llm", token, provider, rest };
}
