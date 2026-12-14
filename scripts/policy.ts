import path from "node:path";

export interface PolicyViolation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
}

type SimpleLayerKind =
  | "types"
  | "config"
  | "dialect-registry"
  | "corpus"
  | "gateway"
  | "sandbox"
  | "harnesses"
  | "grader"
  | "report"
  | "cli";

type Layer =
  { readonly kind: SimpleLayerKind } | { readonly kind: "dialect-impl"; readonly dialect: string };

const EXACT_FILE_LAYERS = new Map<string, SimpleLayerKind>([
  ["src/dialects/registry.ts", "dialect-registry"],
]);

const FOLDER_LAYERS = new Map<string, SimpleLayerKind>([
  ["types", "types"],
  ["config", "config"],
  ["cli", "cli"],
  ["corpus", "corpus"],
  ["gateway", "gateway"],
  ["sandbox", "sandbox"],
  ["harnesses", "harnesses"],
  ["grader", "grader"],
  ["report", "report"],
]);

const ALLOWED_SIMPLE_DEPS: Readonly<Record<SimpleLayerKind, ReadonlySet<Layer["kind"]>>> = {
  types: new Set(["types"]),
  config: new Set(["types", "config"]),
  "dialect-registry": new Set(["types", "dialect-registry", "dialect-impl"]),
  corpus: new Set(["types", "dialect-registry", "corpus"]),
  gateway: new Set(["types", "dialect-registry", "gateway"]),
  sandbox: new Set(["types", "sandbox"]),
  harnesses: new Set(["types", "sandbox", "harnesses"]),
  grader: new Set(["types", "dialect-registry", "grader"]),
  report: new Set(["types", "report"]),
  cli: new Set([
    "types",
    "config",
    "dialect-registry",
    "corpus",
    "gateway",
    "sandbox",
    "harnesses",
    "grader",
    "report",
    "cli",
  ]),
};

const IMPORT_RE = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g;
const BANNER_RE = /^(?:\/\/|\/\*+)\s*(?:={3,}|-{3,}|\*{3,})/;
const STEP_OR_END_RE =
  /^(?:\/\/|\/\*+)\s*(?:step\s+\d+\b|\d+\.\s+(?:first|next|then|finally)\b|end\s+(?:if|for|while|switch|function|of)\b)/i;
const JSDOC_ECHO_RE = /@(?:param|returns?|typedef)\b/;
const DEBT_RE = /\b(?:TODO|FIXME|HACK|XXX)\b/;
const SUPPRESS_RE =
  /@ts-(?:ignore|expect-error|nocheck)\b|\b(?:oxlint-disable|eslint-disable|biome-ignore)\b/;
const EMOJI_RE = /\p{Extended_Pictographic}/u;

function stripInlineStrings(line: string): string {
  return line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, '""');
}

function classifyLayer(relPath: string): Layer | undefined {
  const exact = EXACT_FILE_LAYERS.get(relPath);
  if (exact !== undefined) return { kind: exact };

  const parts = relPath.split("/");
  if (parts[0] !== "src") return undefined;
  if (parts[1] === "dialects" && parts[2] !== undefined) {
    return { kind: "dialect-impl", dialect: parts[2] };
  }
  // src/<layer>.ts belongs to the same layer as src/<layer>/.
  const folder = FOLDER_LAYERS.get((parts[1] ?? "").replace(/\.ts$/, ""));
  return folder !== undefined ? { kind: folder } : undefined;
}

function reportUnlayered(relPath: string, out: PolicyViolation[]): void {
  if (!relPath.startsWith("src/")) return;
  out.push({ file: relPath, line: 1, rule: "layer-dag", message: "File is in no known layer." });
}

function isAllowedInternalImport(from: Layer, targetRel: string): boolean {
  const target = classifyLayer(targetRel);
  if (target === undefined) return false;
  if (from.kind === "dialect-impl") {
    return (
      target.kind === "types" || (target.kind === "dialect-impl" && target.dialect === from.dialect)
    );
  }
  return ALLOWED_SIMPLE_DEPS[from.kind].has(target.kind);
}

function normalizeTargetPath(fromFile: string, specifier: string): string {
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  return joined.endsWith(".ts") ? joined : `${joined}.ts`;
}

function checkLayerAndImports(
  relPath: string,
  lines: readonly string[],
  out: PolicyViolation[],
): void {
  if (
    relPath.startsWith("src/") &&
    relPath.endsWith("/index.ts") &&
    !/^src\/dialects\/[^/]+\/index\.ts$/.test(relPath)
  ) {
    out.push({
      file: relPath,
      line: 1,
      rule: "no-barrel-files",
      message: "Barrel index.ts files are banned outside src/dialects/<dialect>/index.ts.",
    });
  }

  const layer = classifyLayer(relPath);
  if (layer === undefined) {
    reportUnlayered(relPath, out);
    return;
  }

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const stripped = stripInlineStrings(raw);
    if (layer.kind !== "dialect-impl" && /\bBun\.SQL\b/.test(stripped)) {
      out.push({
        file: relPath,
        line: i + 1,
        rule: "layer-dag",
        message: "Bun.SQL is confined to src/dialects/<dialect>/.",
      });
    }
    if ((layer.kind === "report" || layer.kind === "types") && /\bBun\.spawn\b/.test(stripped)) {
      out.push({
        file: relPath,
        line: i + 1,
        rule: "layer-dag",
        message: `${layer.kind} must stay pure and cannot call Bun.spawn.`,
      });
    }
    checkImportSpecifiersOnLine({ relPath, layer, rawLine: raw, lineNo: i + 1 }, out);
  }
}

function checkImportSpecifiersOnLine(
  ctx: {
    readonly relPath: string;
    readonly layer: Layer;
    readonly rawLine: string;
    readonly lineNo: number;
  },
  out: PolicyViolation[],
): void {
  const { relPath, layer, rawLine, lineNo } = ctx;
  if (rawLine.trimStart().startsWith("//")) return;
  for (const match of rawLine.matchAll(IMPORT_RE)) {
    const spec = match[1];
    if (spec === undefined) continue;
    if (
      spec === "libpg-query" &&
      !(layer.kind === "dialect-impl" && layer.dialect === "postgres")
    ) {
      out.push({
        file: relPath,
        line: lineNo,
        rule: "layer-dag",
        message: "libpg-query is confined to src/dialects/postgres/.",
      });
    } else if (
      spec.startsWith("@modelcontextprotocol/") &&
      layer.kind !== "harnesses" &&
      layer.kind !== "gateway"
    ) {
      out.push({
        file: relPath,
        line: lineNo,
        rule: "layer-dag",
        message: "MCP SDK imports are confined to src/harnesses/ and src/gateway/.",
      });
    } else if (spec.startsWith(".")) {
      const target = normalizeTargetPath(relPath, spec);
      if (!isAllowedInternalImport(layer, target)) {
        out.push({
          file: relPath,
          line: lineNo,
          rule: "layer-dag",
          message: `Forbidden import from ${relPath} to ${target} (violates AGENTS.md DAG).`,
        });
      }
    }
  }
}

function isStandaloneComment(trimmed: string): boolean {
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");
}

function checkCommentAndCodeHygiene(
  relPath: string,
  lines: readonly string[],
  out: PolicyViolation[],
): void {
  const isEnvAllowed = !relPath.startsWith("src/") || /^src\/(cli|config)(\.ts$|\/)/.test(relPath);
  const needsMonotonicClock =
    relPath.startsWith("src/gateway/") || relPath.startsWith("src/harnesses/");
  let consecutiveLineComments = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    consecutiveLineComments = trimmed.startsWith("//") ? consecutiveLineComments + 1 : 0;
    if (consecutiveLineComments === 3) {
      out.push({
        file: relPath,
        line: i + 1,
        rule: "comment-conciseness",
        message: "Keep comments to 1-2 lines explaining a non-obvious invariant.",
      });
    }
    if (isStandaloneComment(trimmed)) {
      auditCommentText(relPath, trimmed, i + 1, out);
    } else {
      auditMixedLine({ relPath, raw, lineNo: i + 1, isEnvAllowed, needsMonotonicClock }, out);
    }
  }
}

function auditMixedLine(
  ctx: {
    readonly relPath: string;
    readonly raw: string;
    readonly lineNo: number;
    readonly isEnvAllowed: boolean;
    readonly needsMonotonicClock: boolean;
  },
  out: PolicyViolation[],
): void {
  const codeOnly = stripInlineStrings(ctx.raw);
  const trailingIdx = codeOnly.indexOf("//");
  const codePart = trailingIdx >= 0 ? codeOnly.slice(0, trailingIdx) : codeOnly;
  if (trailingIdx >= 0) {
    auditCommentText(ctx.relPath, ctx.raw.slice(ctx.raw.indexOf("//")).trim(), ctx.lineNo, out);
  }
  auditCodePart(
    {
      relPath: ctx.relPath,
      codePart,
      lineNo: ctx.lineNo,
      isEnvAllowed: ctx.isEnvAllowed,
      needsMonotonicClock: ctx.needsMonotonicClock,
    },
    out,
  );
}

function auditCommentText(
  relPath: string,
  comment: string,
  lineNo: number,
  out: PolicyViolation[],
): void {
  if (SUPPRESS_RE.test(comment)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "no-lint-suppression",
      message: "Compiler and linter suppression comments are banned.",
    });
  }
  if (JSDOC_ECHO_RE.test(comment)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "no-jsdoc-echo",
      message: "JSDoc @param/@returns signature echoes are banned; rely on TypeScript types.",
    });
  }
  if (BANNER_RE.test(comment) || STEP_OR_END_RE.test(comment)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "no-slop-comments",
      message: "Section banners, step narration, and end-of-block comments are banned.",
    });
  }
  if (DEBT_RE.test(comment) || EMOJI_RE.test(comment)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "no-slop-comments",
      message: "TODO/FIXME placeholders and decorative emojis are banned.",
    });
  }
}

function auditCodePart(
  ctx: {
    readonly relPath: string;
    readonly codePart: string;
    readonly lineNo: number;
    readonly isEnvAllowed: boolean;
    readonly needsMonotonicClock: boolean;
  },
  out: PolicyViolation[],
): void {
  const { relPath, codePart, lineNo, isEnvAllowed, needsMonotonicClock } = ctx;
  if (/\bas\s+unknown\s+as\b/.test(codePart)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "no-double-cast",
      message: "Double type assertions (as unknown as T) are banned.",
    });
  }
  if (!isEnvAllowed && /\b(?:process|Bun)\.env\b/.test(codePart)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "boundary-env-only",
      message: "Read environment variables only in src/cli and src/config (.ts or folder).",
    });
  }
  if (needsMonotonicClock && /\b(?:Date|performance)\.now\s*\(/.test(codePart)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "monotonic-clock",
      message: "Use Bun.nanoseconds() instead of Date.now()/performance.now() for trial timing.",
    });
  }
  if (EMOJI_RE.test(codePart)) {
    out.push({
      file: relPath,
      line: lineNo,
      rule: "no-emoji",
      message: "Decorative emojis are banned in source files.",
    });
  }
}

function checkTestHygiene(relPath: string, lines: readonly string[], out: PolicyViolation[]): void {
  if (!relPath.startsWith("test/") || !relPath.endsWith(".test.ts")) return;
  let sawTestCall = false;
  let sawExpectCall = false;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    if (raw.trimStart().startsWith("//")) continue;
    const code = stripInlineStrings(raw);
    if (/\b(?:mock\.module|spyOn|jest\.fn)\s*\(/.test(code)) {
      out.push({
        file: relPath,
        line: i + 1,
        rule: "no-monkey-mocks",
        message: "mock.module and spyOn are banned; inject narrow interfaces instead.",
      });
    }
    if (/\b(?:test|it|describe)\.(?:only|skip|todo)\s*\(/.test(code)) {
      out.push({
        file: relPath,
        line: i + 1,
        rule: "no-focused-or-skipped-tests",
        message: ".only, .skip, and .todo test modifiers are banned.",
      });
    }
    if (/\b(?:test|it)\s*\(/.test(code)) sawTestCall = true;
    if (/\bexpect\s*\(/.test(code)) sawExpectCall = true;
  }

  if (sawTestCall && !sawExpectCall) {
    out.push({
      file: relPath,
      line: 1,
      rule: "require-assertions",
      message: "Test file defines tests without any expect(...) assertions.",
    });
  }
}

export function auditSourceText(relPath: string, content: string): PolicyViolation[] {
  const lines = content.split(/\r?\n/);
  const violations: PolicyViolation[] = [];
  checkLayerAndImports(relPath, lines, violations);
  checkCommentAndCodeHygiene(relPath, lines, violations);
  checkTestHygiene(relPath, lines, violations);
  return violations;
}

async function main(): Promise<number> {
  const benchRoot = path.resolve(import.meta.dir, "..");
  const glob = new Bun.Glob("{src,scripts,test}/**/*.ts");
  const files: string[] = [];
  for await (const rel of glob.scan({ cwd: benchRoot })) {
    files.push(rel.replaceAll("\\", "/"));
  }
  files.sort((a, b) => a.localeCompare(b));

  const violations: PolicyViolation[] = [];
  for (const rel of files) {
    const text = await Bun.file(path.join(benchRoot, rel)).text();
    violations.push(...auditSourceText(rel, text));
  }

  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.file}:${v.line} [${v.rule}] ${v.message}`);
    }
    return 1;
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
