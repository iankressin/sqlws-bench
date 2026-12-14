import { afterAll, expect, test } from "bun:test";
import { connectMcp } from "../src/harnesses/mcp-client.ts";

const reached: string[] = [];
const elsewhere = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    reached.push(new URL(request.url).pathname);
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  },
});
const gateway = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () => Response.redirect(`http://127.0.0.1:${elsewhere.port}/unmetered`, 307),
});

afterAll(async () => {
  await Promise.all([gateway.stop(true), elsewhere.stop(true)]);
});

test("host-side MCP calls refuse a redirect instead of following it off the gateway", async () => {
  const url = `http://127.0.0.1:${gateway.port}/mcp/t/lint`;
  const session = await connectMcp(url, fetch, 2_000, new AbortController().signal);
  expect(session.ok).toBe(false);
  expect(reached).toEqual([]);
});
