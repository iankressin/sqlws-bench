import { expect, test } from "bun:test";
import { gatePath, llmPath, parseGatewayPath } from "../src/types/gateway-paths.ts";

const TOKEN = `trial_${"ab".repeat(16)}`;

test.each(["query", "explain", "submit"] as const)("the %p gate path parses back", (endpoint) => {
  expect(parseGatewayPath(gatePath(TOKEN, endpoint))).toEqual({
    kind: "db",
    token: TOKEN,
    endpoint,
  });
});

test("LLM paths parse back with and without a path below the provider", () => {
  const messages = parseGatewayPath(llmPath(TOKEN, "anthropic", "/v1/messages"));
  expect(messages).toEqual({
    kind: "llm",
    token: TOKEN,
    provider: "anthropic",
    rest: "/v1/messages",
  });
  const base = parseGatewayPath(llmPath(TOKEN, "gemini"));
  expect(base).toEqual({ kind: "llm", token: TOKEN, provider: "gemini", rest: "" });
});

test("a token that needs escaping keeps its value through the path", () => {
  const odd = "a/b c%";
  expect(parseGatewayPath(gatePath(odd, "query"))).toMatchObject({ token: odd });
  expect(parseGatewayPath(llmPath(odd, "xai", "/v1"))).toMatchObject({ token: odd, rest: "/v1" });
});

test("an unknown endpoint still names its trial, and other paths have no route", () => {
  const drop = parseGatewayPath(`/db/${TOKEN}/drop`);
  expect(drop).toEqual({ kind: "db", token: TOKEN, endpoint: null });
  for (const pathname of ["/mcp/x", "/db/%ZZ/query", `/db/${TOKEN}`, "/llm/t", "/"]) {
    expect(parseGatewayPath(pathname)).toBeNull();
  }
});
