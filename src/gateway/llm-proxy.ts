import type {
  Clock,
  FetchFn,
  ModelTokenUsage,
  ProviderId,
  Result,
  TaintReason,
  TrialLedger,
} from "../types.ts";
import type { ProviderKeys } from "../types/gateway.ts";
import { decodeJson, isJsonObject, type JsonObject } from "../types/json.ts";
import { denial, nsToMs, sealedDenial } from "./db-gate.ts";
import { createUsageParser, type UsageReading, usageChunkFilter } from "./sse-usage.ts";

// Providers echo dated snapshot ids such as claude-haiku-4-5-20251001 or gpt-5-2025-08-07.
const SNAPSHOT_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
const GEMINI_MODEL_PREFIX = /^models\//;
const JSON_MEDIA_TYPE = /^application\/json\s*(?:;|$)/i;
const IDENTITY_ENCODING = "identity";
const TRAILING_SLASH = /\/$/;
const NOT_FOUND = 404;
const UPGRADE_REQUIRED = 426;
const READ_METHODS = new Set(["GET", "HEAD"]);
const REDACTED = "redacted";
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
// Only these upstream response headers reach the sandbox. Others can name the operator's account,
// set its cookies, or describe framing that fetch already decoded.
const FORWARDED_RESPONSE_HEADERS = new Set([
  "content-type",
  "retry-after",
  "retry-after-ms",
  "x-should-retry",
  "request-id",
  "x-request-id",
]);
const FORWARDED_RESPONSE_PREFIXES = ["anthropic-ratelimit-", "x-ratelimit-"];

const bearer = (key: string): readonly [string, string] => ["authorization", `Bearer ${key}`];
const AUTH_HEADER: Readonly<Record<ProviderId, (key: string) => readonly [string, string]>> = {
  anthropic: (key) => ["x-api-key", key],
  gemini: (key) => ["x-goog-api-key", key],
  openai: bearer,
  xai: bearer,
  moonshot: bearer,
  openrouter: bearer,
};

// metered forwards under the model guard, and usage_opt_in also turns on streamed usage. relayed
// forwards a bodiless read, redacted strips the operator's identity, and a status answers a probe.
type Handling = "metered" | "usage_opt_in" | "relayed" | "redacted" | typeof UPGRADE_REQUIRED;

// path is anchored on the URL path below the provider base. Group 1, when present, is the model.
interface Route {
  readonly method: string;
  readonly path: RegExp;
  readonly handling: Handling;
}

const CHAT_COMPLETIONS = /^\/v1\/chat\/completions$/;
const RESPONSES: Route = { method: "POST", path: /^\/v1\/responses$/, handling: "metered" };
// Chat Completions streams usage only to a request that sets stream_options.include_usage, but
// OpenRouter always streams it and documents the flag as a no-op.
const CHAT_WIRE: readonly Route[] = [
  { method: "POST", path: CHAT_COMPLETIONS, handling: "usage_opt_in" },
  RESPONSES,
];

// Each row is a call a harness makes. No other upstream path ever receives the real key.
const ROUTES: Readonly<Record<ProviderId, readonly Route[]>> = {
  anthropic: [{ method: "POST", path: /^\/v1\/messages(?:\/count_tokens)?$/, handling: "metered" }],
  openai: [
    ...CHAT_WIRE,
    // Codex opens a WebSocket here first. 426 moves it to POST at once, where any other
    // refusal costs it seven retries.
    { method: "GET", path: /^\/v1\/responses$/, handling: UPGRADE_REQUIRED },
  ],
  xai: [
    ...CHAT_WIRE,
    // Grok will not start until it has read its key record and found its model in the list.
    { method: "GET", path: /^\/v1\/api-key$/, handling: "redacted" },
    { method: "GET", path: /^\/v1\/models$/, handling: "relayed" },
  ],
  moonshot: CHAT_WIRE,
  openrouter: [{ method: "POST", path: CHAT_COMPLETIONS, handling: "metered" }, RESPONSES],
  gemini: [
    {
      method: "POST",
      path: /^\/v1beta\/models\/([\w.-]+):(?:generateContent|streamGenerateContent|countTokens)$/,
      handling: "metered",
    },
  ],
};

type FieldValue = string | boolean | null;

// Async delivery bills the key but returns results only through reads the gateway never forwards,
// so the meter would miss it. It is refused on every provider, documented there or not.
const DELIVERY_RULES: Readonly<Record<string, readonly FieldValue[]>> = {
  background: [false, null],
  deferred: [false, null],
};

// Top-level body fields that pick another model or host, or change the price tier, speed or region
// of the checked model. Each may be absent or hold a listed value; [] forbids it.
const FIELD_RULES: Readonly<Record<ProviderId, Readonly<Record<string, readonly FieldValue[]>>>> = {
  anthropic: {
    service_tier: ["auto", "standard_only"],
    speed: ["standard", null],
    inference_geo: ["global", null],
  },
  openai: {
    // A stored prompt carries its own model, and OpenAI documents no precedence over model.
    prompt: [],
    service_tier: ["auto", "default", null],
  },
  xai: { service_tier: ["default"] },
  moonshot: {},
  openrouter: {
    // Fallback lists, saved presets, and provider preferences each pick other weights or hosts.
    models: [],
    route: [],
    provider: [],
    preset: [],
    fallbacks: [],
    service_tier: ["auto", "default", null],
  },
  // Gemini reads a request field under its proto name and under its camelCase JSON name.
  gemini: { service_tier: ["standard", "unspecified"], serviceTier: ["standard", "unspecified"] },
};

// The block flags and ACLs tell Grok whether its key may serve. Every other field names the account.
const KEY_RECORD_KEPT_FIELDS = new Set(["acls"]);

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

interface Forwarded {
  readonly body: string;
  // The gateway turned on streamed usage that the client did not ask for.
  readonly usageAdded: boolean;
}

interface Admitted {
  readonly handling: Exclude<Handling, typeof UPGRADE_REQUIRED>;
  readonly body: string | null;
  readonly usageAdded: boolean;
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
    cacheWrite1hTokens: prior.cacheWrite1hTokens + usage.cacheWrite1hTokens,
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

function jsonBody(request: Request, raw: ArrayBuffer): Result<JsonObject, string> {
  const encoding = request.headers.get("content-encoding") ?? IDENTITY_ENCODING;
  if (encoding.trim().toLowerCase() !== IDENTITY_ENCODING) {
    return { ok: false, error: `request body encoded as ${encoding}` };
  }
  if (!JSON_MEDIA_TYPE.test(request.headers.get("content-type") ?? "")) {
    return { ok: false, error: "request body is not typed as JSON" };
  }
  const decoded = decodeJson(new TextDecoder().decode(raw));
  if (!decoded.ok || !isJsonObject(decoded.value)) {
    return { ok: false, error: "request body is not a JSON object" };
  }
  return { ok: true, value: decoded.value };
}

// Returns the taint detail, or null when the call names exactly one model, the trial allows it,
// and every ruled field is absent or holds an allowed value.
function modelViolation(
  call: LlmCall,
  inPath: string | undefined,
  body: JsonObject,
): string | null {
  for (const [field, allowed] of Object.entries({
    ...DELIVERY_RULES,
    ...FIELD_RULES[call.provider],
  })) {
    const value = body[field];
    if (Object.hasOwn(body, field) && !allowed.some((one) => one === value)) {
      return `request sets ${field} to ${JSON.stringify(value)}`;
    }
  }
  const inBody = body["model"];
  if (inBody !== undefined && typeof inBody !== "string") return "request model is not a string";
  const named = new Set([inPath, inBody?.replace(GEMINI_MODEL_PREFIX, "")]);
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

// Returns the body with streamed usage turned on, or null when it is not streamed or already on.
function withStreamUsage(body: JsonObject): JsonObject | null {
  const given = body["stream_options"];
  const options: JsonObject = isJsonObject(given) ? given : {};
  if (body["stream"] !== true || options["include_usage"] === true) return null;
  return { ...body, stream_options: { ...options, include_usage: true } };
}

// Returns the body to forward, or the taint detail. An unreadable body taints like a forbidden
// model, since it hides the model just as well.
function guardedBody(call: LlmCall, route: Matched, raw: ArrayBuffer): Result<Forwarded, string> {
  const body = jsonBody(call.request, raw);
  if (!body.ok) return body;
  const violation = modelViolation(call, route.inPath, body.value);
  if (violation !== null) return { ok: false, error: violation };
  const optedIn = route.handling === "usage_opt_in" ? withStreamUsage(body.value) : null;
  // Upstream parses only what the guard parsed, so a repeated key cannot name a second model.
  const forwarded = JSON.stringify(optedIn ?? body.value);
  return { ok: true, value: { body: forwarded, usageAdded: optedIn !== null } };
}

// Harnesses probe with unlisted reads. The gateway answers them itself, and Bun.serve drops any GET
// or HEAD body, so nothing leaves the host and no taint is due.
function refuseUnlisted(call: LlmCall): Result<never, Response> {
  const { method } = call.request;
  if (READ_METHODS.has(method)) {
    return { ok: false, error: new Response(null, { status: NOT_FOUND }) };
  }
  const detail = `${call.provider} ${method} ${call.upstreamUrl.pathname}`;
  return forbid(call.meter, { kind: "blocked_egress", detail });
}

// The seal is checked before the route table and the model guard, so a sealed trial gains no taint.
async function admit(deps: LlmProxyDeps, call: LlmCall): Promise<Result<Admitted, Response>> {
  const route = matchRoute(deps, call);
  const guarded = route?.handling === "metered" || route?.handling === "usage_opt_in";
  const raw = guarded ? await call.request.arrayBuffer() : null;
  if (call.revoked.aborted) return { ok: false, error: sealedDenial() };
  if (route === undefined) return refuseUnlisted(call);
  if (typeof route.handling === "number") {
    return { ok: false, error: new Response(null, { status: route.handling }) };
  }
  const { handling } = route;
  if (raw === null) return { ok: true, value: { handling, body: null, usageAdded: false } };
  const body = guardedBody(call, route, raw);
  if (!body.ok) return forbid(call.meter, { kind: "unauthorized_model", detail: body.error });
  return { ok: true, value: { handling, ...body.value } };
}

function upstreamRequest(call: LlmCall, key: string, body: string | null): Request {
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

function forwardedHeaders(upstream: Headers): Headers {
  const forwarded = (name: string): boolean =>
    FORWARDED_RESPONSE_HEADERS.has(name) ||
    FORWARDED_RESPONSE_PREFIXES.some((prefix) => name.startsWith(prefix));
  return new Headers([...upstream].filter(([name]) => forwarded(name)));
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
  const headers = forwardedHeaders(upstream.headers);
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

// The client did not ask for streamed usage, so the chunk the gateway asked for ends at the meter.
function withoutUsageChunk(metered: Response): Response {
  if (metered.body === null) return metered;
  return new Response(metered.body.pipeThrough(usageChunkFilter()), metered);
}

// Booleans and ACLs pass unchanged and every other value becomes a placeholder. A record that is
// not a JSON object passes only its status.
async function redactedResponse(
  deps: LlmProxyDeps,
  interval: Interval,
  upstream: Response,
): Promise<Response> {
  const text = await upstream.text().finally(() => {
    interval.endNs = deps.clock.nowNs();
  });
  const record = decodeJson(text);
  if (!record.ok || !isJsonObject(record.value)) {
    return new Response(null, { status: upstream.status });
  }
  const fields = Object.entries(record.value).map(([field, value]) => {
    const kept = typeof value === "boolean" || KEY_RECORD_KEPT_FIELDS.has(field);
    return [field, kept ? value : REDACTED];
  });
  return Response.json(Object.fromEntries(fields), { status: upstream.status });
}

export async function proxyLlmRequest(deps: LlmProxyDeps, call: LlmCall): Promise<Response> {
  const key = deps.providerKeys[call.provider];
  if (key === undefined) {
    return denial("bad_request", `The gateway holds no API key for provider ${call.provider}.`);
  }
  const admitted = await admit(deps, call);
  if (!admitted.ok) return admitted.error;
  const { handling, body, usageAdded } = admitted.value;
  const interval: Interval = { startNs: deps.clock.nowNs(), endNs: null };
  call.meter.intervals.push(interval);
  let upstream: Response;
  try {
    upstream = await deps.fetch(upstreamRequest(call, key, body));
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
  if (handling === "redacted") return redactedResponse(deps, interval, upstream);
  const metered = meteredResponse(deps, call, interval, upstream);
  return usageAdded ? withoutUsageChunk(metered) : metered;
}
