import { expect, test } from "bun:test";
import { parseProfilesToml } from "../src/config.ts";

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
