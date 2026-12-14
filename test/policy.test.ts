import { describe, expect, test } from "bun:test";
import { auditSourceText } from "../scripts/policy.ts";
import { runCli } from "../src/cli.ts";

describe("anti-slop policy gate", () => {
  test("accepts clean code and concise SQL invariant comments", () => {
    const clean = [
      'import type { TaskId } from "../types/ids.ts";',
      "// SQL SUM over zero non-NULL rows returns NULL, whereas COUNT returns 0.",
      "export function formatTask(id: TaskId): string {",
      "  return id;",
      "}",
    ].join("\n");
    expect(auditSourceText("src/report/summary.ts", clean)).toEqual([]);
  });

  const plantedCases: readonly {
    readonly name: string;
    readonly file: string;
    readonly code: string;
    readonly expectedRule: string;
  }[] = [
    {
      name: "forbidden cross-layer import from report to postgres dialect",
      file: "src/report/table.ts",
      code: 'import { parseSql } from "../dialects/postgres/parser.ts";\nexport const x = parseSql;',
      expectedRule: "layer-dag",
    },
    {
      name: "libpg-query leaked outside src/dialects/postgres",
      file: "src/grader/anti-cheat.ts",
      code: 'import { parse } from "libpg-query";\nexport const p = parse;',
      expectedRule: "layer-dag",
    },
    {
      name: "Bun.SQL used outside src/dialects",
      file: "src/harnesses/api-agent.ts",
      code: 'const db = new Bun.SQL("postgres://localhost/db");\nexport { db };',
      expectedRule: "layer-dag",
    },
    {
      name: "barrel index.ts outside dialect plugin boundary",
      file: "src/grader/index.ts",
      code: 'export { compare } from "./compare.ts";',
      expectedRule: "no-barrel-files",
    },
    {
      name: "compiler suppression comment",
      file: "src/grader/compare.ts",
      code: `// @${"ts-ignore"}\nexport const x = 1;`,
      expectedRule: "no-lint-suppression",
    },
    {
      name: "double type assertion",
      file: "src/grader/compare.ts",
      code: `export const x = 1 ${"as unknown as"} string;`,
      expectedRule: "no-double-cast",
    },
    {
      name: "JSDoc signature echo",
      file: "src/grader/compare.ts",
      code: `/**\n * @${"param"} x The value\n */\nexport function f(x: number): number { return x; }`,
      expectedRule: "no-jsdoc-echo",
    },
    {
      name: "decorative banner comment",
      file: "src/grader/compare.ts",
      code: "// ======== Helpers ========\nexport const x = 1;",
      expectedRule: "no-slop-comments",
    },
    {
      name: "workflow step narration comment",
      file: "src/grader/compare.ts",
      code: "// Step 1: validate input\nexport const x = 1;",
      expectedRule: "no-slop-comments",
    },
    {
      name: "over-long essay comment block",
      file: "src/grader/compare.ts",
      code: "// Line one.\n// Line two.\n// Line three.\nexport const x = 1;",
      expectedRule: "comment-conciseness",
    },
    {
      name: "environment variable read outside cli/config boundary",
      file: "src/gateway/llm-proxy.ts",
      code: `export const key = ${"Bun.env"}["XAI_API_KEY"];`,
      expectedRule: "boundary-env-only",
    },
    {
      name: "non-monotonic clock inside gateway",
      file: "src/gateway/db-gate.ts",
      code: `export const started = ${"Date.now"}();`,
      expectedRule: "monotonic-clock",
    },
    {
      name: "monkey-patching mock in test",
      file: "test/sample.test.ts",
      code: `${"mock.module"}("x", () => ({}));\ntest("a", () => { expect(1).toBe(1); });`,
      expectedRule: "no-monkey-mocks",
    },
    {
      name: "zero-assertion smoke test",
      file: "test/empty.test.ts",
      code: 'test("smoke", () => { const x = 1 + 1; void x; });',
      expectedRule: "require-assertions",
    },
  ];

  for (const tc of plantedCases) {
    test(`rejects ${tc.name}`, () => {
      const rules = auditSourceText(tc.file, tc.code).map((v) => v.rule);
      expect(rules).toContain(tc.expectedRule);
    });
  }
});

describe("cli entrypoint", () => {
  test("prints usage on --help and exits 0", () => {
    const lines: string[] = [];
    const code = runCli(["--help"], (line) => {
      lines.push(line);
    });
    expect(code).toBe(0);
    expect(lines[0]).toContain("Usage: sqlbench");
  });
});
