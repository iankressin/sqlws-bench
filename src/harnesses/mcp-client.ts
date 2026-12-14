import type { FetchFn, Result } from "../types.ts";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "sqlbench", version: "1" };
const MAX_ERROR_BODY_CHARS = 200;

type JsonObject = Readonly<Record<string, unknown>>;

interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonObject;
}

interface McpSession {
  readonly tools: readonly McpTool[];
  callTool(name: string, args: JsonObject, timeoutMs: number): Promise<Result<string, string>>;
}

interface RpcMessage {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: JsonObject;
  readonly id?: number;
}

type RpcSend = (message: RpcMessage, timeoutMs: number) => Promise<Result<unknown, string>>;

const ok = <V>(value: V): Result<V, never> => ({ ok: true, value });
const err = (error: string): Result<never, string> => ({ ok: false, error });

interface PostInit {
  readonly headers: HeadersInit;
  readonly body: string;
  readonly signal: AbortSignal;
}

// Host-side requests never follow redirects, so a 3xx cannot steer the host to an unmetered URL.
export function postRequest(url: string, init: PostInit): Request {
  return new Request(url, { ...init, method: "POST", redirect: "error" });
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function decodeJson(text: string): Result<unknown, string> {
  try {
    const value: unknown = JSON.parse(text);
    return ok(value);
  } catch (error) {
    return err(`invalid JSON: ${error instanceof Error ? error.message : "parse failed"}`);
  }
}

function rpcReply(message: JsonObject): Result<unknown, string> {
  const failure = message["error"];
  if (!isJsonObject(failure)) return ok(message["result"]);
  return err(`MCP error ${JSON.stringify(failure["code"])}: ${JSON.stringify(failure["message"])}`);
}

function replyFor(payloads: readonly string[], id: number): Result<unknown, string> {
  for (const payload of payloads) {
    const decoded = decodeJson(payload);
    if (!decoded.ok) return decoded;
    if (isJsonObject(decoded.value) && decoded.value["id"] === id) return rpcReply(decoded.value);
  }
  return err(`no JSON-RPC response for request ${id}`);
}

function sseData(body: string): readonly string[] {
  return body
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trimStart())
        .join("\n"),
    )
    .filter((data) => data !== "");
}

function transportFailure(
  error: unknown,
  timeoutMs: number,
  deadline: AbortSignal,
): Result<never, string> {
  if (deadline.aborted) return err("aborted by the trial deadline");
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return err(`timed out after ${timeoutMs} ms`);
  }
  return err(`transport failed: ${error instanceof Error ? error.message : "unknown error"}`);
}

function httpTransport(url: string, fetchFn: FetchFn, deadline: AbortSignal): RpcSend {
  let sessionId: string | null = null;
  const post = async (message: RpcMessage, timeoutMs: number): Promise<Result<unknown, string>> => {
    const headers = new Headers({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    });
    if (sessionId !== null) headers.set("mcp-session-id", sessionId);
    const body = JSON.stringify(message);
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(timeoutMs)]);
    const response = await fetchFn(postRequest(url, { headers, body, signal }));
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    const text = await response.text();
    if (!response.ok) return err(`HTTP ${response.status}: ${text.slice(0, MAX_ERROR_BODY_CHARS)}`);
    if (message.id === undefined) return ok(null);
    const isSse = response.headers.get("content-type")?.startsWith("text/event-stream") === true;
    return replyFor(isSse ? sseData(text) : [text], message.id);
  };
  return (message, timeoutMs) =>
    post(message, timeoutMs).catch((error: unknown) =>
      transportFailure(error, timeoutMs, deadline),
    );
}

function parseTools(result: unknown): Result<readonly McpTool[], string> {
  const listed = isJsonObject(result) ? result["tools"] : undefined;
  if (!isJsonList(listed)) return err("tools/list returned no tools array");
  const tools: McpTool[] = [];
  for (const tool of listed) {
    if (!isJsonObject(tool) || typeof tool["name"] !== "string") return err("malformed tool entry");
    const description = tool["description"];
    const schema = tool["inputSchema"];
    tools.push({
      name: tool["name"],
      description: typeof description === "string" ? description : "",
      inputSchema: isJsonObject(schema) ? schema : { type: "object" },
    });
  }
  return ok(tools);
}

function toolText(result: unknown): Result<string, string> {
  const parts = isJsonObject(result) && isJsonList(result["content"]) ? result["content"] : [];
  const text = parts
    .map((part) => {
      if (!isJsonObject(part)) return "[malformed content]";
      return typeof part["text"] === "string" ? part["text"] : `[${String(part["type"])} omitted]`;
    })
    .join("\n");
  return isJsonObject(result) && result["isError"] === true ? err(text) : ok(text);
}

export async function connectMcp(
  url: string,
  fetchFn: FetchFn,
  timeoutMs: number,
  deadline: AbortSignal,
): Promise<Result<McpSession, string>> {
  const send = httpTransport(url, fetchFn, deadline);
  let lastId = 0;
  const request = (method: string, params: JsonObject, callTimeoutMs: number) => {
    lastId += 1;
    return send({ jsonrpc: "2.0", id: lastId, method, params }, callTimeoutMs);
  };
  const init = { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO };
  const handshake = await request("initialize", init, timeoutMs);
  const initialized = handshake.ok
    ? await send({ jsonrpc: "2.0", method: "notifications/initialized" }, timeoutMs)
    : handshake;
  const listed = initialized.ok ? await request("tools/list", {}, timeoutMs) : initialized;
  const tools = listed.ok ? parseTools(listed.value) : listed;
  if (!tools.ok) return tools;
  return ok({
    tools: tools.value,
    callTool: async (name, args, callTimeoutMs) => {
      const reply = await request("tools/call", { name, arguments: args }, callTimeoutMs);
      return reply.ok ? toolText(reply.value) : reply;
    },
  });
}
