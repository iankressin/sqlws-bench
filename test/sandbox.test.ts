import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as aug from "../src/sandbox/augmentation.ts";
import * as sbx from "../src/sandbox/sbx.ts";
import { isTrialToken, type TrialToken } from "../src/types/ids.ts";
import type {
  AgentPreset,
  AugmentationProfile,
  CliHarnessId,
  HarnessSpec,
} from "../src/types/harness.ts";
import type { SandboxCommand, SandboxHandle, SandboxSpec } from "../src/types/sandbox.ts";

type Files = Readonly<Record<string, string>>;

const C = "/tmp/clean";
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const words = (line: string): string[] => line.replaceAll("~", C).split(" ").filter(Boolean);
const failure = (pending: Promise<unknown>): Promise<string> => pending.then(() => "ok", String);

function token(raw: string): TrialToken {
  if (!isTrialToken(raw)) throw new Error(`invalid token ${raw}`);
  return raw;
}

const TOKEN = token(`trial_${"ab".repeat(16)}`);
const OTHER_TOKEN = token(`trial_${"cd".repeat(16)}`);

function memoryReader(files: Files): aug.BundleReader {
  const under = (root: string): string[] =>
    Object.keys(files).flatMap((file) =>
      file.startsWith(`${root}/`) ? [file.slice(root.length + 1)] : [],
    );
  return {
    listFiles: async (root) => (Object.hasOwn(files, root) ? [""] : under(root)),
    readFile: async (file) =>
      new TextEncoder().encode(files[file] ?? (await Promise.reject(new Error(`no ${file}`)))),
  };
}

const SKILL = "/h/skills/pg-tuning/SKILL.md";
const NOTES = "/h/skills/pg-tuning/ref/notes.md";
const BUNDLE: Files = {
  [SKILL]: "---\nname: pg-tuning\n---\nRead EXPLAIN first.",
  [NOTES]: "notes",
  "/h/guide.md": "Prefer-CTEs.",
  "/h/bin/sqlws": "#!/bin/sh\n",
  "/h/claude/sql-checker/plugin.json": "{}",
  "/h/pi/check.ts": "export default {};",
  "/h/schemas/shop.toml": "[[tables]]",
};

const NO_FILES = { instructionsFile: null, sqlwsSchemas: null };
const NONE = { ...NO_FILES, skills: [], mcpServers: {}, plugins: {}, extraBinaries: [] };
const RAW: AugmentationProfile = { ...NONE, name: "raw", description: "Baseline" };

const AUG: AugmentationProfile = {
  name: "sqlws",
  description: "Skill, MCP servers, instructions, plugins, and a binary",
  skills: ["/h/skills/pg-tuning"],
  mcpServers: {
    pg: { transport: "http", url: "http://host.docker.internal:${GATEWAY_PORT}/m/${TRIAL_TOKEN}" },
    lint: { transport: "stdio", command: "lint-mcp", args: [], env: { GATE: "${TRIAL_TOKEN}" } },
  },
  instructionsFile: "/h/guide.md",
  plugins: { "claude-code": ["/h/claude/sql-checker"], pi: ["/h/pi/check.ts"] },
  extraBinaries: ["/h/bin/sqlws"],
  sqlwsSchemas: null,
};

const API: HarnessSpec = { kind: "api-agent", apiStyle: "anthropic-messages", maxTurns: 30 };
const TRIAL = { token: TOKEN, port: 4100 };
const PRESET = { name: "p", provider: "xai", model: "m", allowedModels: [] } as const;

function request(profile: AugmentationProfile, harness: HarnessSpec, trial = TRIAL) {
  const preset: AgentPreset = { ...PRESET, harness };
  return { profile, preset, token: trial.token, gatewayPort: trial.port };
}

const materialize = aug.createAugmentationMaterializer(memoryReader(BUNDLE));
// One row per harness: env | MCP config path | raw args | augmented args | other staged files |
// MCP URL key. Words split on spaces, ~ stands for /tmp/clean, and a trailing /@ is the skill.
const LAYOUTS: Readonly<Record<CliHarnessId, string>> = {
  "claude-code":
    'HOME=~ CLAUDE_CONFIG_DIR=~/.claude | ~/.claude/mcp.json | --bare --strict-mcp-config --mcp-config ~/.claude/mcp.json | --strict-mcp-config --mcp-config ~/.claude/mcp.json --plugin-dir ~/.claude/plugins/sql-checker | ~/.claude/CLAUDE.md ~/.claude/skills/@ ~/.claude/plugins/sql-checker/plugin.json | "type": "http"',
  codex:
    "HOME=~ CODEX_HOME=~/.codex | ~/.codex/config.toml | | | ~/.codex/AGENTS.md ~/.codex/skills/@ | url =",
  "gemini-cli":
    'HOME=~ GEMINI_CLI_HOME=~ | ~/.gemini/settings.json | | | ~/.gemini/GEMINI.md ~/.gemini/skills/@ | "httpUrl"',
  "grok-cli":
    "HOME=~ GROK_HOME=~/.grok | ~/.grok/config.toml | --no-memory | --no-memory --rules Prefer-CTEs. | ~/.grok/skills/@ | url =",
  pi: 'HOME=~ PI_CODING_AGENT_DIR=~/.pi | ~/.pi/mcp.json | --no-session --no-extensions --no-skills --no-mcp --no-prompt-templates --no-context-files | --no-session --no-extensions --no-skills --no-prompt-templates --no-context-files --skill ~/.pi/skills/pg-tuning -e ~/.pi/extensions/check.ts --append-system-prompt Prefer-CTEs. | ~/.pi/skills/@ ~/.pi/extensions/check.ts | "url"',
  agy: 'HOME=~ | ~/.gemini/config/mcp_config.json | --disable-slash-commands | --disable-slash-commands | ~/.gemini/GEMINI.md ~/.gemini/config/skills/@ | "serverUrl"',
  hermes:
    'HOME=~ HERMES_HOME=~/.hermes | ~/.hermes/config.yaml | --ignore-user-config --ignore-rules | --skills pg-tuning | /workspace/AGENTS.md ~/.hermes/skills/@ | "url"',
};

const EMPTY = '{\n  "mcpServers": {}\n}\n';
const EMPTY_CONFIGS: Readonly<Record<CliHarnessId, string>> = {
  "claude-code": EMPTY,
  codex: "[mcp_servers]\n",
  "gemini-cli": '{\n  "mcpServers": {},\n  "contextFileName": []\n}\n',
  "grok-cli": "[cli]\nauto_update = false\n\n[mcp_servers]\n",
  pi: EMPTY,
  agy: EMPTY,
  hermes: '{\n  "mcp_servers": {}\n}\n',
};

const isCli = (id: string): id is CliHarnessId => Object.hasOwn(LAYOUTS, id);
const CLI_IDS = Object.keys(LAYOUTS).filter(isCli);
const BIN = `${C}/bin/sqlws`;
const skillFiles = (word: string): string[] =>
  word.endsWith("/@")
    ? ["SKILL.md", "ref/notes.md"].map((file) => word.replace("@", `pg-tuning/${file}`))
    : [word];

function layout(id: CliHarnessId) {
  const [env = "", config = "", raw = "", augmented = "", files = "", urlKey = ""] = LAYOUTS[id]
    .split("|")
    .map((field) => field.trim());
  const paths = [...words(config), ...words(files).flatMap(skillFiles), BIN];
  return { env, config: words(config)[0] ?? "", raw, augmented, paths, urlKey };
}

test.each(CLI_IDS)("raw %s stages only an empty MCP config plus isolation flags", async (id) => {
  const want = layout(id);
  const out = await materialize(request(RAW, { kind: "cli", id }));
  expect(out.digestSha256).toMatch(/^[0-9a-f]{64}$/);
  expect({ ...out, digestSha256: "" }).toEqual({
    profile: "raw",
    digestSha256: "",
    files: [{ kind: "inline", guestPath: want.config, content: EMPTY_CONFIGS[id] }],
    extraArgs: words(want.raw),
    extraEnv: Object.fromEntries(new URLSearchParams(words(want.env).join("&"))),
    skillDirs: [],
    mcpServers: {},
    instructions: null,
  });
});

test.each(CLI_IDS)("augmented %s gets the bundle in its native layout", async (id) => {
  const want = layout(id);
  const out = await materialize(request(AUG, { kind: "cli", id }));
  expect(out.extraArgs).toEqual(words(want.augmented));
  expect(out.files.map((file) => file.guestPath)).toEqual(want.paths);
  expect(out.files.at(-1)).toEqual({ kind: "host_path", guestPath: BIN, hostPath: "/h/bin/sqlws" });
  const content = out.files[0]?.kind === "inline" ? out.files[0].content : "";
  expect(content).toContain(want.urlKey);
  expect(content).toContain(`http://host.docker.internal:4100/m/${TOKEN}`);
  expect(content).toMatch(new RegExp(`GATE"?\\s*[:=]\\s*"${TOKEN}"`));
  expect(content).not.toContain("${");
});

test("instructions and a binary leave claude-code's raw arguments and config in place", async () => {
  const claude: HarnessSpec = { kind: "cli", id: "claude-code" };
  const extras = {
    instructionsFile: "/h/guide.md",
    extraBinaries: ["/h/bin/sqlws"],
    sqlwsSchemas: "/h/schemas",
  };
  const raw = await materialize(request(RAW, claude));
  const out = await materialize(request({ ...RAW, ...extras, name: "sqlws" }, claude));
  expect(raw.extraArgs).toContain("--bare");
  expect(out.extraArgs).toEqual([...raw.extraArgs, "--append-system-prompt", "Prefer-CTEs."]);
  expect(out.extraEnv).toEqual(raw.extraEnv);
  const binary = { kind: "host_path", guestPath: BIN, hostPath: "/h/bin/sqlws" } as const;
  expect(out.files).toEqual([...raw.files, binary]);
});

test("api-agent gets host skill paths, host-reachable MCP URLs, and instruction text", async () => {
  expect(await materialize(request(AUG, API))).toMatchObject({
    files: [],
    extraArgs: [],
    extraEnv: {},
    skillDirs: ["/h/skills/pg-tuning"],
    instructions: "Prefer-CTEs.",
    mcpServers: {
      pg: { transport: "http", url: `http://127.0.0.1:4100/m/${TOKEN}` },
      lint: { transport: "stdio", command: "lint-mcp", args: [], env: { GATE: TOKEN } },
    },
  });
});

test("cmd stages under its own paths and every harness refuses items it cannot load", async () => {
  const dirs = { skillDir: ".my-cli/skills", mcpConfigTemplate: ".my-cli/mcp.json" };
  const cmd: HarnessSpec = { kind: "cmd", binary: "cli", argsTemplate: [], rawEnv: {}, ...dirs };
  const out = await materialize(request({ ...AUG, instructionsFile: null }, cmd));
  const paths = words("~/.my-cli/mcp.json ~/.my-cli/skills/@").flatMap(skillFiles);
  expect(out.files.map((file) => file.guestPath)).toEqual([...paths, BIN]);
  expect(out.extraEnv).toEqual({ HOME: C });
  expect(await failure(materialize(request(AUG, cmd)))).toContain("instructions");
  const codexPlugins = { ...AUG, plugins: { codex: ["/h/pi/check.ts"] } };
  const codex = request(codexPlugins, { kind: "cli", id: "codex" });
  expect(await failure(materialize(codex))).toContain("plugins");
});

test("the digest covers every bundle byte and ignores preset, token, and port", async () => {
  const withSchemas = { ...AUG, sqlwsSchemas: "/h/schemas" };
  const digest = async (files: Files): Promise<string> =>
    (await aug.createAugmentationMaterializer(memoryReader(files))(request(withSchemas, API)))
      .digestSha256;
  const base = await digest(BUNDLE);
  const elsewhere = request(
    withSchemas,
    { kind: "cli", id: "codex" },
    { token: OTHER_TOKEN, port: 4200 },
  );
  expect((await materialize(elsewhere)).digestSha256).toBe(base);
  expect(await digest({ ...BUNDLE, [SKILL]: `${BUNDLE[SKILL]}!` })).not.toBe(base);
  expect(await digest({ ...BUNDLE, [NOTES]: "notez" })).not.toBe(base);
  expect(await digest({ ...BUNDLE, "/h/schemas/shop.toml": "[[table]]" })).not.toBe(base);
  expect((await materialize(request(RAW, API))).digestSha256).not.toBe(base);
});

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "sqlbench-1c-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("fsBundleReader lists regular files and refuses any symlink in a bundle", async () => {
  await withTempDir(async (dir) => {
    const at = (relative: string): string => path.join(dir, relative);
    await mkdir(at("skill/ref"), { recursive: true });
    await writeFile(at("skill/SKILL.md"), "s");
    await writeFile(at("skill/ref/.hidden"), "h");
    await writeFile(at("id_ed25519"), "PRIVATE KEY");
    const listed = await aug.fsBundleReader.listFiles(at("skill"));
    expect([...listed].sort()).toEqual(["SKILL.md", "ref/.hidden"]);
    expect(await aug.fsBundleReader.listFiles(at("skill/SKILL.md"))).toEqual([""]);
    expect(text(await aug.fsBundleReader.readFile(at("skill/ref/.hidden")))).toBe("h");
    const fromDisk = aug.createAugmentationMaterializer(aug.fsBundleReader);
    const codex = request({ ...RAW, skills: [at("skill")] }, { kind: "cli", id: "codex" });
    for (const [link, target] of Object.entries({ key: "id_ed25519", "ref/up": "." })) {
      await symlink(at(target), at(`skill/${link}`));
      const refused = `Error: bundle ${at("skill")}: ${link} is a symlink`;
      expect(await failure(fromDisk(codex))).toBe(refused);
      await rm(at(`skill/${link}`));
    }
  });
});

type Script = { readonly exitCode?: number; readonly stdout?: string; readonly hang?: boolean };

// Each fake process writes its script and exits at once, or hangs until kill() ends it.
function fakeSpawn(script: (argv: readonly string[]) => Script = () => ({})) {
  const calls: { readonly argv: readonly string[]; readonly stdin: Promise<string | null> }[] = [];
  const kills: string[] = [];
  const spawn: sbx.SpawnFn = ({ argv, stdin }) => {
    calls.push({ argv, stdin: stdin === null ? Promise.resolve(null) : stdin.text() });
    const plan = script(argv);
    const exit = Promise.withResolvers<number>();
    const stream = (content: string): ReadableStream<Uint8Array> =>
      new ReadableStream({
        start: async (controller) => {
          if (content !== "") controller.enqueue(new TextEncoder().encode(content));
          await exit.promise;
          controller.close();
        },
      });
    const failed = plan.exitCode !== undefined && plan.exitCode !== 0;
    const kill = (): void => {
      kills.push(argv[1] ?? "");
      exit.resolve(137);
    };
    const proc = { stdout: stream(plan.stdout ?? ""), stderr: stream(failed ? "boom" : ""), kill };
    if (plan.hang !== true) exit.resolve(plan.exitCode ?? 0);
    return { ...proc, exited: exit.promise };
  };
  return { calls, kills, runner: sbx.createSbxSandboxRunner({ spawn }) };
}

const SPEC: SandboxSpec = { name: "sqlbench-t1", template: "tpl:v1", gatewayPort: 4100 };
const BOX: SandboxHandle = { name: "sqlbench-t1" };

const ALLOWED: Script = { stdout: "Allowed\n" };
const DENIED: Script = { exitCode: 1, stdout: "Denied (default deny)\n" };
// A fake host policy answers each `sbx policy check network` call for its target.
const policy = (answer: (target: string) => Script) => (argv: readonly string[]) =>
  argv[2] === "check" ? answer(argv.at(-1) ?? "") : {};
const openGateway = (rest: Script) => policy((t) => (t === "localhost:4100" ? ALLOWED : rest));

test("create boots the local template and kit, mounts no host path and opens only the gateway", async () => {
  const fake = fakeSpawn(openGateway(DENIED));
  expect(await fake.runner.create(SPEC)).toEqual(BOX);
  const [create = [], allow, check, ...probes] = fake.calls.map((call) => call.argv);
  expect(create).toEqual(sbx.sbxCreateArgv(SPEC));
  const kit = path.resolve(import.meta.dir, "../sandbox-kit/shell");
  expect(create.filter((arg) => !arg.startsWith("-"))).toEqual(["sbx", "create", kit]);
  const base = await Bun.file(path.join(kit, "shell.dockerfile")).text();
  expect(base).toMatch(/^FROM docker\.io\/sbx\/shell@sha256:[0-9a-f]{64}$/m);
  const flags =
    "--pull=never --skills=off --static-mcp=none --template=tpl:v1 **.anthropic.com **.openai.com **.x.ai **.moonshot.ai **.openrouter.ai generativelanguage.googleapis.com localhost:5432 localhost:54317";
  const wanted = words(flags).map((arg) => (arg.startsWith("-") ? arg : `--deny-network=${arg}`));
  expect(wanted.filter((flag) => !create.includes(flag))).toEqual([]);
  const allowed = "sbx policy allow network --no-input --sandbox=sqlbench-t1 localhost:4100";
  expect([allow, check]).toEqual([words(allowed), words(allowed.replace("allow", "check"))]);
  const mustDeny =
    "api.anthropic.com:443 api.openai.com:443 api.x.ai:443 generativelanguage.googleapis.com:443 api.moonshot.ai:443 openrouter.ai:443 example.com:443 api.groq.com:443 localhost:5432 localhost:54317";
  expect(probes.map((argv) => argv.at(-1))).toEqual(words(mustDeny));
  expect(await failure(fake.runner.create({ ...SPEC, name: "--rm" }))).toContain("invalid sandbox");
});

// sbx also exits 1 when it fails to evaluate a check, so only the printed verdict counts.
const BROKEN: readonly (readonly [string, (argv: readonly string[]) => Script, RegExp])[] = [
  ["allows all", policy(() => ALLOWED), /example\.com:443 got allowed, want denied/],
  ["blocks the gateway", policy(() => DENIED), /localhost:4100 got denied, want allowed/],
  ["cannot answer", openGateway({ exitCode: 1 }), /no verdict, want denied.+policy init deny-all/],
  ["refuses the rule", (argv) => (argv[2] === "allow" ? { exitCode: 1 } : {}), /code 1: boom/],
];

test.each(BROKEN)("create removes the sandbox when the host policy %s", async (_, script, why) => {
  const fake = fakeSpawn(script);
  expect(await failure(fake.runner.create(SPEC))).toMatch(why);
  expect(fake.calls.at(-1)?.argv).toEqual(words("sbx rm --no-input --force sqlbench-t1"));
});

test("copyIn writes each file through the sandbox user and keeps host permission bits", async () => {
  await withTempDir(async (dir) => {
    const host = path.join(dir, "sqlws");
    await writeFile(host, "#!/bin/sh\n");
    await chmod(host, 0o755);
    const fake = fakeSpawn();
    await fake.runner.copyIn(BOX, [
      { kind: "inline", guestPath: "/workspace/TASK.md", content: "Find authors." },
      { kind: "host_path", guestPath: BIN, hostPath: host },
    ]);
    expect(fake.calls.map((call) => [...call.argv.slice(4, 6), ...call.argv.slice(-2)])).toEqual([
      ["--interactive", "sqlbench-t1", "/workspace/TASK.md", "644"],
      ["--interactive", "sqlbench-t1", BIN, "755"],
    ]);
    const stdin = await Promise.all(fake.calls.map((call) => call.stdin));
    expect(stdin).toEqual(["Find authors.", "#!/bin/sh\n"]);
  });
});

const COMMAND: SandboxCommand = {
  argv: ["claude", "-p", "hi"],
  env: { SQLBENCH_TRIAL_TOKEN: TOKEN, HOME: C },
  cwd: "/workspace",
  timeoutMs: 1_000,
  signal: new AbortController().signal,
  stdout: () => undefined,
  stderr: () => undefined,
};

test("exec passes only the command env, streams output, and reports the exit code", async () => {
  const argv = sbx.sbxExecArgv(BOX, COMMAND);
  const line = `sbx exec --no-input --no-progress --workdir=/workspace --env=HOME=~ --env=SQLBENCH_TRIAL_TOKEN=${TOKEN} sqlbench-t1 claude -p hi`;
  expect(argv).toEqual(words(line));
  const fake = fakeSpawn(() => ({ exitCode: 7, stdout: "out" }));
  const seen: string[] = [];
  const stdout = (chunk: Uint8Array): void => void seen.push(`1:${text(chunk)}`);
  const stderr = (chunk: Uint8Array): void => void seen.push(`2:${text(chunk)}`);
  const outcome = await fake.runner.exec(BOX, { ...COMMAND, stdout, stderr });
  expect(outcome).toEqual({ kind: "exited", exitCode: 7 });
  expect(fake.calls[0]?.argv).toEqual(argv);
  expect(seen.sort()).toEqual(["1:out", "2:boom"]);
});

test("exec kills a command that outlives timeoutMs or its abort signal", async () => {
  const fake = fakeSpawn(() => ({ hang: true }));
  expect(await fake.runner.exec(BOX, { ...COMMAND, timeoutMs: 20 })).toEqual({ kind: "timed_out" });
  const abort = new AbortController();
  const pending = fake.runner.exec(BOX, { ...COMMAND, timeoutMs: 60_000, signal: abort.signal });
  abort.abort();
  expect(await pending).toEqual({ kind: "aborted" });
  const early = await fake.runner.exec(BOX, { ...COMMAND, signal: AbortSignal.abort() });
  expect(early).toEqual({ kind: "aborted" });
  expect([fake.kills, fake.calls.length]).toEqual([["exec", "exec"], 2]);
});

test("extractFile returns null for an absent file, and destroy runs sbx rm once", async () => {
  const fake = fakeSpawn((argv) =>
    argv.at(-1) === "/workspace/none.sql" ? { exitCode: 3 } : { stdout: "SELECT 1;\n" },
  );
  expect(await fake.runner.extractFile(BOX, "/workspace/none.sql")).toBeNull();
  expect(await fake.runner.extractFile(BOX, "/workspace/answer.sql")).toBe("SELECT 1;\n");
  await fake.runner.destroy(BOX);
  await fake.runner.destroy(BOX);
  const removals = fake.calls.slice(2).map((call) => call.argv);
  expect(removals).toEqual([words("sbx rm --no-input --force sqlbench-t1")]);
});

test("spawnWithBun pipes stdin into a real process and returns both streams", async () => {
  const argv = ["sh", "-c", "cat; echo err >&2; exit 3"];
  const proc = sbx.spawnWithBun({ argv, stdin: new Blob(["hi"]) });
  const streams = [new Response(proc.stdout).text(), new Response(proc.stderr).text()];
  expect(await Promise.all([proc.exited, ...streams])).toEqual([3, "hi", "err\n"]);
});
