import { expect, test } from "bun:test";
import { runGateClient } from "../src/sandbox/gate-client.ts";
import type { GateQueryData } from "../src/types/gateway.ts";
import type { GateError } from "../src/types/ledger.ts";

type Files = Readonly<Record<string, string>>;

const GATE = "http://host.docker.internal:4100";
const TOKEN = `trial_${"ab".repeat(16)}`;
const words = (line: string): string[] => line.split(" ").filter(Boolean);

type GateExtra = { readonly files?: Files; readonly gateUrl?: string };

async function gate(argv: readonly string[], reply: unknown, status = 200, extra: GateExtra = {}) {
  const requests: { readonly url: string; readonly body: string }[] = [];
  const out: string[] = [];
  const code = await runGateClient({
    argv,
    gateUrl: extra.gateUrl ?? GATE,
    token: TOKEN,
    fetch: async (request) => {
      requests.push({ url: request.url, body: await request.text() });
      if (reply instanceof Error) throw reply;
      return new Response(typeof reply === "string" ? reply : JSON.stringify(reply), { status });
    },
    readFile: async (file) => extra.files?.[file] ?? Promise.reject(new Error(`ENOENT: ${file}`)),
    write: (chunk) => void out.push(chunk),
  });
  return { code, out: out.join(""), requests };
}

test("query renders an aligned table that tells SQL NULL apart from the text NULL", async () => {
  const rows = [
    ["1", null],
    ["22", "NULL"],
    ["3", "a|b"],
  ];
  const meta = { truncated: false, execMs: 3, queriesRemaining: 24 };
  const data: GateQueryData = { columns: ["id", "note"], rows, ...meta };
  const result = await gate(["query", "SELECT id, note FROM t"], { ok: true, value: data });
  expect(result.code).toBe(0);
  expect(result.out).toBe(
    'id | note\n---+-------\n1  | NULL\n22 | "NULL"\n3  | "a|b"\n(3 rows, 3 ms, 24 queries left)\n',
  );
  const body = JSON.stringify({ sql: "SELECT id, note FROM t" });
  expect(result.requests).toEqual([{ url: `${GATE}/db/${TOKEN}/query`, body }]);
});

const STATUS_BY_CODE: Readonly<Record<GateError["code"], number>> = {
  unknown_trial: 404,
  trial_sealed: 409,
  budget_exhausted: 429,
  mode_forbidden: 403,
  bad_request: 400,
  sql_rejected: 400,
  db_error: 400,
  timeout: 504,
  gateway_fault: 500,
};

test.each(Object.entries(STATUS_BY_CODE))("%s exits 1 with one line", async (code, status) => {
  const error = { code, message: "first line\n  detail" };
  const result = await gate(["submit", "SELECT 1"], { ok: false, error }, status);
  expect([result.code, result.out]).toEqual([1, `sqlbench: ${code}: first line detail\n`]);
});

test("explain prints the plan and submit -f sends the file's SQL", async () => {
  const plan = { planSummary: "Result  (cost=0.00..0.01 rows=1 width=4)", execMs: 1 };
  const explain = await gate(["explain", "SELECT 1"], { ok: true, value: plan });
  expect(explain.out).toBe(`${plan.planSummary}\n(planned in 1 ms)\n`);
  const sealed = { ok: true, value: { sealedAtNs: "123" } };
  const answer = { files: { "/workspace/answer.sql": "SELECT 2" } };
  const submit = await gate(["submit", "-f", "/workspace/answer.sql"], sealed, 200, answer);
  expect([explain.code, submit.code]).toEqual([0, 0]);
  const body = JSON.stringify({ sql: "SELECT 2" });
  expect(submit.requests).toEqual([{ url: `${GATE}/db/${TOKEN}/submit`, body }]);
});

const BLANK = { files: { "/blank": " \n" } };
const BAD_ARGV = ["", "drop x", "query -f", "query x y", "query -f /none", "query -f /blank"];

test.each(BAD_ARGV)("argv '%s' exits 2 without calling the gate", async (argv) => {
  const result = await gate(words(argv), { ok: true, value: {} }, 200, BLANK);
  expect([result.code, result.requests.length]).toEqual([2, 0]);
});

test("transport failures and bodies that are not gate envelopes exit 1", async () => {
  const down = await gate(["query", "SELECT 1"], new Error("connection refused"));
  expect([down.code, down.out]).toEqual([1, "sqlbench: gate request failed: connection refused\n"]);
  const unset = await gate(["query", "SELECT 1"], {}, 200, { gateUrl: "" });
  expect([unset.code, unset.requests.length]).toEqual([1, 0]);
  const html = await gate(["query", "SELECT 1"], "<html>bad gateway</html>", 502);
  expect(html.out).toStartWith("sqlbench: gate replied HTTP 502 with an unreadable body:");
  const malformed = await gate(["query", "SELECT 1"], { ok: true, value: { columns: [1] } });
  expect(malformed.out).toBe("sqlbench: gate replied HTTP 200 with a malformed query result\n");
  expect([html.code, malformed.code]).toEqual([1, 1]);
});
