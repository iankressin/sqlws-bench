import type {
  Clock,
  FetchFn,
  ModelTokenUsage,
  ProviderId,
  ProviderKeys,
  Result,
  TaintReason,
  TrialLedger,
} from "../types.ts";
import { denial, nsToMs, sealedDenial } from "./db-gate.ts";
import { createUsageParser, decodeJson, isRecord, type UsageReading } from "./sse-usage.ts";

// Providers echo dated snapshot ids such as claude-haiku-4-5-20251001 or gpt-5-2025-08-07.
const SNAPSHOT_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
const GEMINI_MODEL_PREFIX = /^models\//;
const JSON_MEDIA_TYPE = /^application\/json\s*(?:;|$)/i;
const IDENTITY_ENCODING = "identity";
const TRAILING_SLASH = /\/$/;
const NOT_FOUND = 404;
const UPGRADE_REQUIRED = 426;
const KEY_QUERY_PARAM = "key";
const CREDENTIAL_HEADERS = ["authorization", "x-api-key", "x-goog-api-key", "api-key"];
const HOP_REQUEST_HEADERS = [
  "host",
  "connection",
  "keep-alive",
  "content-length",
  "transfer-encoding",
  "proxy-authorization",
  "proxy-connection",
];
// fetch decodes the upstream body and Bun.serve reframes it, so these would describe other bytes.
const STALE_RESPONSE_HEADERS = [
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
];

const bearer = (key: string): readonly [string, string] => ["authorization", `Bearer ${key}`];
const AUTH_HEADER: Readonly<Record<ProviderId, (key: string) => readonly [string, string]>> = {
  anthropic: (key) => ["x-api-key", key],
  gemini: (key) => ["x-goog-api-key", key],
  openai: bearer,
  xai: bearer,
  moonshot: bearer,
  openrouter: bearer,
};

// metered forwards under the model guard and relayed forwards a bodiless read. A status is the
// gateway's own answer to a harness probe, which it neither forwards nor taints.
type Handling = "metered" | "relayed" | typeof NOT_FOUND | typeof UPGRADE_REQUIRED;

// path is anchored on the URL path below the provider base. Group 1, when present, is the model.
interface Route {
  readonly method: string;
  readonly path: RegExp;
  readonly handling: Handling;
}

const CHAT_WIRE: readonly Route[] = [
  { method: "POST", path: /^\/v1\/(?:chat\/completions|responses)$/, handling: "metered" },
];

// Each row is a call a harness makes. No other upstream path ever receives the real key.
const ROUTES: Readonly<Record<ProviderId, readonly Route[]>> = {
  anthropic: [
    { method: "POST", path: /^\/v1\/messages(?:\/count_tokens)?$/, handling: "metered" },
    // Claude Code checks connectivity with this before its first message and runs without it.
    { method: "HEAD", path: /^\/api\/hello$/, handling: NOT_FOUND },
  ],
  openai: [
    ...CHAT_WIRE,
    // Codex opens a WebSocket here first. 426 moves it to POST at once, where any other
    // refusal costs it seven retries.
    { method: "GET", path: /^\/v1\/responses$/, handling: UPGRADE_REQUIRED },
  ],
  xai: [
    ...CHAT_WIRE,
    // Grok will not start until it has read its key record and found its model in the list.
    { method: "GET", path: /^\/v1\/(?:api-key|models)$/, handling: "relayed" },
  ],
  moonshot: CHAT_WIRE,
  openrouter: CHAT_WIRE,
  gemini: [
    {
      method: "POST",
      path: /^\/v1beta\/models\/([\w.-]+):(?:generateContent|streamGenerateContent|countTokens)$/,
      handling: "metered",
    },
  ],
};

interface Interval {
  readonly startNs: bigint;
  endNs: bigint | null;
}

export interface WireMeter {
  readonly usage: Map<string, ModelTokenUsage>;
  readonly intervals: Interval[];
  readonly taints: TaintReason[];
}

interface LlmProxyDeps {
  readonly clock: Clock;
  readonly fetch: FetchFn;
  readonly providerKeys: ProviderKeys;
  readonly upstreamBases: Readonly<Record<ProviderId, string>>;
}

interface Matched {
  readonly handling: Handling;
  readonly inPath: string | undefined;
}

export interface LlmCall {
  readonly request: Request;
  readonly provider: ProviderId;
  readonly upstreamUrl: URL;
  readonly allowedModels: readonly string[];
  readonly meter: WireMeter;
  readonly revoked: AbortSignal;
}

export function createWireMeter(): WireMeter {
  return { usage: new Map(), intervals: [], taints: [] };
}

export function taint(meter: WireMeter, reason: TaintReason): void {
  const known = meter.taints.some((t) => t.kind === reason.kind && t.detail === reason.detail);
  if (!known) meter.taints.push(reason);
}

export function readWireMeter(
  meter: WireMeter,
  cutoffNs: bigint,
): Pick<TrialLedger, "usageByModel" | "llmNetworkMs" | "taintReasons"> {
  let unionNs = 0n;
  let coveredToNs = meter.intervals[0]?.startNs ?? 0n;
  // Intervals are appended in start order, so one forward sweep counts overlapping time once.
  for (const { startNs, endNs } of meter.intervals) {
    const clippedEndNs = endNs === null || endNs > cutoffNs ? cutoffNs : endNs;
    const fromNs = startNs > coveredToNs ? startNs : coveredToNs;
    if (clippedEndNs > fromNs) {
      unionNs += clippedEndNs - fromNs;
      coveredToNs = clippedEndNs;
    }
  }
  return {
    usageByModel: Object.fromEntries(meter.usage),
    llmNetworkMs: nsToMs(unionNs),
    taintReasons: [...meter.taints],
  };
}

function addUsage(meter: WireMeter, { model, usage }: UsageReading): void {
  const prior = meter.usage.get(model);
  if (prior === undefined) {
    meter.usage.set(model, usage);
    return;
  }
  meter.usage.set(model, {
    uncachedInputTokens: prior.uncachedInputTokens + usage.uncachedInputTokens,
    cacheReadTokens: prior.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: prior.cacheWriteTokens + usage.cacheWriteTokens,
    reasoningTokens: prior.reasoningTokens + usage.reasoningTokens,
    outputTokens: prior.outputTokens + usage.outputTokens,
    requestCount: prior.requestCount + usage.requestCount,
  });
}

function isAllowedModel(allowed: readonly string[], model: string): boolean {
  return allowed.includes(model) || allowed.includes(model.replace(SNAPSHOT_SUFFIX, ""));
}

// The match runs on the exact path that is forwarded, and no pattern admits a percent escape,
// an empty segment, or a query, so upstream cannot read a different path than the table did.
function matchRoute(deps: LlmProxyDeps, call: LlmCall): Matched | undefined {
  const root = new URL(deps.upstreamBases[call.provider]).pathname.replace(TRAILING_SLASH, "");
  const { pathname } = call.upstreamUrl;
  if (!pathname.startsWith(`${root}/`)) return undefined;
  const below = pathname.slice(root.length);
  for (const route of ROUTES[call.provider]) {
    const match = route.method === call.request.method ? route.path.exec(below) : null;
    if (match !== null) return { handling: route.handling, inPath: match[1] };
  }
  return undefined;
}

function bodyModel(request: Request, body: ArrayBuffer): Result<string | undefined, string> {
  const encoding = request.headers.get("content-encoding") ?? IDENTITY_ENCODING;
  if (encoding.trim().toLowerCase() !== IDENTITY_ENCODING) {
    return { ok: false, error: `request body encoded as ${encoding}` };
  }
  if (!JSON_MEDIA_TYPE.test(request.headers.get("content-type") ?? "")) {
    return { ok: false, error: "request body is not typed as JSON" };
  }
  const decoded = decodeJson(new TextDecoder().decode(body));
  if (!decoded.ok || !isRecord(decoded.value)) {
    return { ok: false, error: "request body is not a JSON object" };
  }
  const model = decoded.value["model"];
  if (model === undefined) return { ok: true, value: undefined };
  if (typeof model !== "string") return { ok: false, error: "request model is not a string" };
  return { ok: true, value: model.replace(GEMINI_MODEL_PREFIX, "") };
}

// Returns the taint detail, or null when the call names exactly one model and the trial allows
// it. An unreadable body taints like a forbidden model, since it hides the model just as well.
function modelViolation(
  call: LlmCall,
  inPath: string | undefined,
  body: ArrayBuffer,
): string | null {
  const inBody = bodyModel(call.request, body);
  if (!inBody.ok) return inBody.error;
  const named = new Set([inPath, inBody.value]);
  named.delete(undefined);
  const [model] = named;
  if (model === undefined || named.size > 1) {
    return `request names ${[...named].join(" and ") || "no model"}`;
  }
  return isAllowedModel(call.allowedModels, model) ? null : `request for ${model}`;
}

function forbid(meter: WireMeter, reason: TaintReason): Result<never, Response> {
  taint(meter, reason);
  const message = `Refused and recorded as ${reason.kind}: ${reason.detail}.`;
  return { ok: false, error: denial("mode_forbidden", message) };
}

// The seal is checked before the route table and the model guard, so a sealed trial gains no taint.
async function admit(
  deps: LlmProxyDeps,
  call: LlmCall,
): Promise<Result<ArrayBuffer | null, Response>> {
  const route = matchRoute(deps, call);
  const body = route?.handling === "metered" ? await call.request.arrayBuffer() : null;
  if (call.revoked.aborted) return { ok: false, error: sealedDenial() };
  if (route === undefined) {
    const detail = `${call.provider} ${call.request.method} ${call.upstreamUrl.pathname}`;
    return forbid(call.meter, { kind: "blocked_egress", detail });
  }
  if (typeof route.handling === "number") {
    return { ok: false, error: new Response(null, { status: route.handling }) };
  }
  const violation = body === null ? null : modelViolation(call, route.inPath, body);
  if (violation === null) return { ok: true, value: body };
  return forbid(call.meter, { kind: "unauthorized_model", detail: violation });
}

function upstreamRequest(call: LlmCall, key: string, body: ArrayBuffer | null): Request {
  const url = new URL(call.upstreamUrl);
  url.searchParams.delete(KEY_QUERY_PARAM);
  const headers = new Headers(call.request.headers);
  for (const name of [...CREDENTIAL_HEADERS, ...HOP_REQUEST_HEADERS]) headers.delete(name);
  // An identity body keeps the usage frames readable and the forwarded headers truthful.
  headers.set("accept-encoding", "identity");
  const [authName, authValue] = AUTH_HEADER[call.provider](key);
  headers.set(authName, authValue);
  return new Request(url, {
    method: call.request.method,
    headers,
    body,
    // Following a redirect would hand the real key to whatever host the redirect names.
    redirect: "manual",
    signal: call.revoked,
  });
}

function meteredResponse(
  deps: LlmProxyDeps,
  call: LlmCall,
  interval: Interval,
  upstream: Response,
): Response {
  const parser = createUsageParser(upstream.headers.get("content-type"));
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    interval.endNs = deps.clock.nowNs();
    const reading = parser.finish();
    // The seal froze the ledger, so a response that ends after it adds no usage.
    if (reading === null || call.revoked.aborted) return;
    addUsage(call.meter, reading);
    if (!isAllowedModel(call.allowedModels, reading.model)) {
      taint(call.meter, { kind: "unauthorized_model", detail: `response from ${reading.model}` });
    }
  };
  const headers = new Headers(upstream.headers);
  for (const name of STALE_RESPONSE_HEADERS) headers.delete(name);
  const init = { status: upstream.status, statusText: upstream.statusText, headers };
  if (upstream.body === null) {
    settle();
    return new Response(null, init);
  }
  // flush runs on a clean end and cancel on a client disconnect or upstream error.
  const tee = {
    transform(chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>): void {
      parser.push(chunk);
      controller.enqueue(chunk);
    },
    flush: settle,
    cancel: settle,
  };
  return new Response(upstream.body.pipeThrough(new TransformStream(tee)), init);
}

export async function proxyLlmRequest(deps: LlmProxyDeps, call: LlmCall): Promise<Response> {
  const key = deps.providerKeys[call.provider];
  if (key === undefined) {
    return denial("bad_request", `The gateway holds no API key for provider ${call.provider}.`);
  }
  const admitted = await admit(deps, call);
  if (!admitted.ok) return admitted.error;
  const interval: Interval = { startNs: deps.clock.nowNs(), endNs: null };
  call.meter.intervals.push(interval);
  let upstream: Response;
  try {
    upstream = await deps.fetch(upstreamRequest(call, key, admitted.value));
  } catch (error) {
    interval.endNs = deps.clock.nowNs();
    if (call.revoked.aborted) return sealedDenial();
    throw new Error(`Upstream ${call.provider} request failed`, { cause: error });
  }
  // A revoked trial's open interval needs no end stamp: the ledger clips it at the cutoff.
  if (call.revoked.aborted) {
    await upstream.body?.cancel();
    return sealedDenial();
  }
  return meteredResponse(deps, call, interval, upstream);
}
