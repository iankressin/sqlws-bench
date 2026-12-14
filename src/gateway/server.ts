import {
  type Clock,
  type DbCallEntry,
  type DialectAdapter,
  type DialectId,
  type ExecCaps,
  type FetchFn,
  type GateResponse,
  isTrialToken,
  type ProviderId,
  type ProviderKeys,
  type TrialGatewayPort,
  type TrialToken,
} from "../types.ts";
import {
  closeGateTrial,
  denial,
  type GateTrial,
  handleDbRequest,
  openGateTrial,
} from "./db-gate.ts";
import {
  createWireMeter,
  type LlmCall,
  proxyLlmRequest,
  readWireMeter,
  taint,
  type WireMeter,
} from "./llm-proxy.ts";
import { ensureMitmCa, issueLeafCert, startFront } from "./mitm-ca.ts";

const MAX_REQUEST_BODY_BYTES = 64 * 1024 * 1024;
// Bun.serve checks idle sockets on a 4 s tick, so a client that stalls while sending its request
// is cut 4 to 8 s after its last byte.
export const REQUEST_IDLE_TIMEOUT_S = 8;
const IDLE_TIMEOUT_DISABLED_S = 0;
const LOOPBACK = "127.0.0.1";
const DB_PATH = /^\/db\/([^/]+)\/([^/]+)$/;
const LLM_PATH = /^\/llm\/([^/]+)\/([^/]+)(\/.*)?$/;
const BEARER_PREFIX = /^Bearer\s+/i;
const ENDPOINTS: Readonly<Record<string, DbCallEntry["endpoint"]>> = {
  query: "query",
  explain: "explain",
  submit: "submit",
};

type UpstreamBases = Readonly<Record<ProviderId, string>>;

export const UPSTREAM_BASES: UpstreamBases = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com",
  xai: "https://api.x.ai",
  moonshot: "https://api.moonshot.ai",
  openrouter: "https://openrouter.ai/api",
  gemini: "https://generativelanguage.googleapis.com",
};

// mitmCacheDir holds the CA that sandboxes trust. null refuses every CONNECT.
export interface GatewayOptions {
  readonly clock: Clock;
  readonly fetch: FetchFn;
  readonly dialects: (dialect: DialectId) => DialectAdapter;
  readonly providerKeys: ProviderKeys;
  readonly execCaps: ExecCaps;
  readonly upstreamBases: UpstreamBases;
  readonly mitmCacheDir: string | null;
}

export interface GatewayServer extends TrialGatewayPort {
  readonly port: number;
  stop(): Promise<void>;
}

interface Trial {
  readonly gate: GateTrial;
  readonly meter: WireMeter;
}

type IdleTimer = Pick<Bun.Server<undefined>, "timeout">;

interface RouteContext {
  readonly options: GatewayOptions;
  readonly providerByAuthority: ReadonlyMap<string, ProviderId>;
  readonly findTrial: (raw: string) => Trial | undefined;
  readonly server: IdleTimer;
}

function authorityOf(url: URL): string {
  const defaultPort = url.protocol === "http:" ? "80" : "443";
  return `${url.hostname}:${url.port === "" ? defaultPort : url.port}`;
}

function isProviderId(bases: UpstreamBases, raw: string): raw is ProviderId {
  return Object.hasOwn(bases, raw);
}

function providersByAuthority(bases: UpstreamBases): ReadonlyMap<string, ProviderId> {
  const providers = new Map<string, ProviderId>();
  for (const [provider, base] of Object.entries(bases)) {
    if (isProviderId(bases, provider)) providers.set(authorityOf(new URL(base)), provider);
  }
  return providers;
}

function unknownTrial(): Response {
  return denial("unknown_trial", "No active trial matches this token.");
}

function sentinelCredential(request: Request, url: URL): string {
  const { headers } = request;
  const bearer = headers.get("authorization")?.replace(BEARER_PREFIX, "");
  const key = headers.get("x-api-key") ?? headers.get("x-goog-api-key") ?? bearer;
  return key ?? url.searchParams.get("key") ?? "";
}

function faultReply(error: Error): Response {
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : "";
  const reply: GateResponse<never> = {
    ok: false,
    error: { code: "gateway_fault", message: `Gateway fault: ${error.message}${cause}` },
  };
  return Response.json(reply, { status: 500 });
}

function proxyForTrial(
  options: GatewayOptions,
  trial: Trial,
  target: Pick<LlmCall, "request" | "provider" | "upstreamUrl">,
): Promise<Response> {
  return proxyLlmRequest(options, {
    ...target,
    allowedModels: trial.gate.registration.allowedModels,
    meter: trial.meter,
    revoked: trial.gate.revocation.signal,
  });
}

// The idle bound would also cut a slow query or a silent model stream. A trial's request lifts it
// once its body is in, and the end of its response restores it for the keep-alive socket.
async function serveTrialRequest(
  server: IdleTimer,
  request: Request,
  handle: (received: Request) => Promise<Response>,
): Promise<Response> {
  const lift = (): void => server.timeout(request, IDLE_TIMEOUT_DISABLED_S);
  const restore = (): void => server.timeout(request, REQUEST_IDLE_TIMEOUT_S);
  if (request.body === null) lift();
  const body = request.body?.pipeThrough(new TransformStream({ flush: lift })) ?? null;
  const received = body === null ? request : new Request(request, { body });
  const response = await handle(received).catch((error: unknown) => {
    restore();
    throw error;
  });
  if (response.body === null) {
    restore();
    return response;
  }
  // Bun calls cancel when the response source fails or the client leaves.
  const ends = { flush: restore, cancel: restore };
  return new Response(response.body.pipeThrough(new TransformStream(ends)), response);
}

function routeDb(
  ctx: RouteContext,
  request: Request,
  [, token = "", rawEndpoint = ""]: RegExpExecArray,
): Response | Promise<Response> {
  const trial = ctx.findTrial(token);
  if (trial === undefined) return unknownTrial();
  const endpoint = ENDPOINTS[rawEndpoint];
  if (endpoint === undefined || request.method !== "POST") {
    return denial("bad_request", "Use POST /db/<token>/query, explain, or submit.");
  }
  return serveTrialRequest(ctx.server, request, (received) =>
    handleDbRequest(ctx.options, trial.gate, endpoint, received),
  );
}

function routeLlm(
  ctx: RouteContext,
  request: Request,
  [, token = "", provider = "", rest = ""]: RegExpExecArray,
): Response | Promise<Response> {
  const { options } = ctx;
  const trial = ctx.findTrial(token);
  if (trial === undefined) return unknownTrial();
  if (!isProviderId(options.upstreamBases, provider)) {
    return denial("bad_request", `The gateway proxies no provider named ${provider}.`);
  }
  const { search } = new URL(request.url);
  const upstreamUrl = new URL(`${options.upstreamBases[provider]}${rest}${search}`);
  return serveTrialRequest(ctx.server, request, (received) =>
    proxyForTrial(options, trial, { request: received, provider, upstreamUrl }),
  );
}

function routePlain(ctx: RouteContext, request: Request): Response | Promise<Response> {
  const { pathname } = new URL(request.url);
  const db = DB_PATH.exec(pathname);
  if (db !== null) return routeDb(ctx, request, db);
  const llm = LLM_PATH.exec(pathname);
  if (llm !== null) return routeLlm(ctx, request, llm);
  return denial("bad_request", `The gateway has no route for ${pathname}.`);
}

// A CLI that ignores its base URL arrives here through CONNECT with the trial token as its key.
function routeIntercepted(ctx: RouteContext, request: Request): Response | Promise<Response> {
  const url = new URL(request.url);
  const provider = ctx.providerByAuthority.get(authorityOf(url));
  if (provider === undefined) {
    return denial("bad_request", `The gateway meters no provider at ${url.host}.`);
  }
  const trial = ctx.findTrial(sentinelCredential(request, url));
  if (trial === undefined) return unknownTrial();
  return serveTrialRequest(ctx.server, request, (received) =>
    proxyForTrial(ctx.options, trial, { request: received, provider, upstreamUrl: url }),
  );
}

function requirePort(server: { readonly port: number | undefined }): number {
  if (server.port === undefined) throw new Error("A gateway listener did not bind a TCP port");
  return server.port;
}

export async function startGatewayServer(options: GatewayOptions): Promise<GatewayServer> {
  const trials = new Map<TrialToken, Trial>();
  const findTrial = (raw: string): Trial | undefined =>
    isTrialToken(raw) ? trials.get(raw) : undefined;
  const providerByAuthority = providersByAuthority(options.upstreamBases);
  const shared = { options, providerByAuthority, findTrial };
  const serveOptions = {
    hostname: LOOPBACK,
    port: 0,
    idleTimeout: REQUEST_IDLE_TIMEOUT_S,
    maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
    error: faultReply,
  };
  const hosts = Object.values(options.upstreamBases).map((base) => new URL(base).hostname);
  const leaf =
    options.mitmCacheDir === null
      ? null
      : await issueLeafCert(await ensureMitmCa(options.mitmCacheDir), hosts);
  const http = Bun.serve({
    ...serveOptions,
    fetch: (request, server) => routePlain({ ...shared, server }, request),
  });
  const tls =
    leaf === null
      ? null
      : Bun.serve({
          ...serveOptions,
          tls: leaf,
          fetch: (request, server) => routeIntercepted({ ...shared, server }, request),
        });
  const front = await startFront({
    httpPort: requirePort(http),
    tlsPort: tls === null ? null : requirePort(tls),
    allowedAuthorities: new Set(providerByAuthority.keys()),
    onRefused: (authority, proxyUser) => {
      const trial = findTrial(proxyUser ?? "");
      if (trial === undefined || trial.gate.revocation.signal.aborted) return;
      taint(trial.meter, { kind: "blocked_egress", detail: authority });
    },
  });

  return {
    port: front.port,
    registerTrial(registration, onSealed) {
      if (trials.has(registration.token)) {
        throw new Error(`Trial ${registration.token} is already registered`);
      }
      const gate = openGateTrial(registration, options.clock.nowNs(), onSealed);
      trials.set(registration.token, { gate, meter: createWireMeter() });
    },
    finalizeTrial(token, exit) {
      const trial = trials.get(token);
      if (trial === undefined) return Promise.reject(new Error(`Trial ${token} is not registered`));
      trials.delete(token);
      const { cutoffNs, ledger } = closeGateTrial(trial.gate, exit);
      return Promise.resolve({ ...ledger, ...readWireMeter(trial.meter, cutoffNs) });
    },
    async stop() {
      await front.stop();
      await Promise.all([http.stop(true), tls?.stop(true)]);
    },
  };
}
