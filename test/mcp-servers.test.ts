import { afterAll, expect, test } from "bun:test";
import { parseProfilesToml } from "../src/config.ts";
import { connectMcp } from "../src/harnesses/mcp-client.ts";
import { isJsonObject } from "../src/types/json.ts";

const ROOTS = { baseDir: "/bench", homeDir: "/h" };
const withServer = (spec: string): string =>
  `[profiles.raw]\ndescription = "baseline"\n[profiles.p]\ndescription = "d"\nmcp_servers.x = ${spec}\n`;

test("profiles.toml refuses an HTTP MCP server, naming the missing route, and loads stdio", () => {
  const stdio = parseProfilesToml(withServer('{ transport = "stdio", command = "lint" }'), ROOTS);
  const lint = { transport: "stdio", command: "lint", args: [], env: {} } as const;
  expect(stdio[1]?.mcpServers).toEqual({ x: lint });
  const http = withServer('{ transport = "http", url = "http://127.0.0.1:4100/mcp/t/x" }');
  const refusal = /mcp_servers\.x\.transport: .*gateway has no \/mcp\/<trial_token>\/ route/;
  expect(() => parseProfilesToml(http, ROOTS)).toThrow(refusal);
});

const STALL_MS = 2_000;
const ABORT_AFTER_MS = 50;
const ABORTED_WITHIN_MS = 500;
const CONNECT_TIMEOUT_MS = 1_000;
const TOOL_TIMEOUT_MS = 60_000;

const stalled = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const message: unknown = await request.json();
    const [method, id] = isJsonObject(message) ? [message["method"], message["id"]] : [];
    if (method === "tools/call") await Bun.sleep(STALL_MS);
    const tools = [{ name: "slow", inputSchema: { type: "object" } }];
    const late = { content: [{ type: "text", text: "late" }] };
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: method === "tools/list" ? { tools } : late,
    });
  },
});
afterAll(() => stalled.stop(true));

test("aborting the trial deadline ends a stalled MCP call as aborted, not as a late reply", async () => {
  const url = `http://127.0.0.1:${stalled.port}/mcp`;
  const deadline = new AbortController();
  const session = await connectMcp(url, fetch, CONNECT_TIMEOUT_MS, deadline.signal);
  const started = Bun.nanoseconds();
  const call = session.ok ? session.value.callTool("slow", {}, TOOL_TIMEOUT_MS) : session;
  setTimeout(() => deadline.abort(), ABORT_AFTER_MS);
  const reply = await call;
  const elapsedMs = (Bun.nanoseconds() - started) / 1e6;
  const aborted = { ok: false, error: "aborted by the trial deadline" } as const;
  expect({ reply, fast: elapsedMs < ABORTED_WITHIN_MS }).toEqual({ reply: aborted, fast: true });
  expect(await connectMcp(url, fetch, CONNECT_TIMEOUT_MS, deadline.signal)).toEqual(aborted);
});
