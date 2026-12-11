import type {
  Clock,
  FetchFn,
  ModelTokenUsage,
  ProviderId,
  ProviderKeys,
  TaintReason,
  TrialLedger,
} from "../types.ts";
import { denial, nsToMs, sealedDenial } from "./db-gate.ts";
import { createUsageParser, decodeJson, isRecord, type UsageReading } from "./sse-usage.ts";

// Providers echo dated snapshot ids such as claude-haiku-4-5-20251001 or gpt-5-2025-08-07.
const SNAPSHOT_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
// Gemini names the model in the path, as in /v1beta/models/<model>:generateContent.
const MODEL_IN_PATH = /\/models\/([^/:]+):/;
const GEMINI_MODEL_PREFIX = /^models\//;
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

function namedModels(url: URL, body: ArrayBuffer): readonly string[] {
  const named: string[] = [];
  const inPath = MODEL_IN_PATH.exec(url.pathname)?.[1];
  if (inPath !== undefined) named.push(inPath);
  const decoded = decodeJson(new TextDecoder().decode(body));
  const inBody = decoded.ok && isRecord(decoded.value) ? decoded.value["model"] : undefined;
  if (typeof inBody === "string") named.push(inBody.replace(GEMINI_MODEL_PREFIX, ""));
  return named;
}

function upstreamRequest(call: LlmCall, key: string, body: ArrayBuffer): Request {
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
    body: body.byteLength > 0 ? body : null,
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
  const body = await call.request.arrayBuffer();
  if (call.revoked.aborted) return sealedDenial();
  const forbidden = namedModels(call.upstreamUrl, body).find(
    (model) => !isAllowedModel(call.allowedModels, model),
  );
  if (forbidden !== undefined) {
    taint(call.meter, { kind: "unauthorized_model", detail: `request for ${forbidden}` });
    return denial("mode_forbidden", `Model ${forbidden} is not in this trial's allowed_models.`);
  }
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
  return meteredResponse(deps, call, interval, upstream);
}
