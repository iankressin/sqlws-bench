import { afterAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hostPorts, runCli } from "../src/cli.ts";
import type { CliPorts } from "../src/cli/context.ts";
import { createDownloader, writeTaskManifest } from "../src/corpus/manifest.ts";
import { RUN_FILES, writeRunConfig } from "../src/grader/run-files.ts";
import { isDbId, isRunId, isTaskId } from "../src/types/ids.ts";
import type { DatabaseAdmin, DialectAdapter } from "../src/types/dialect.ts";
import type { TaskSpec } from "../src/types/task.ts";
import type { FetchFn } from "../src/types/ports.ts";
import type { SandboxRunner } from "../src/types/sandbox.ts";

const REPO = path.resolve(import.meta.dir, "..");
const TOKEN = `trial_${"1f".repeat(16)}`;
const DB_ENV = {
  BENCH_PG_ADMIN_URL: "postgres://bench_admin:pw@127.0.0.1:1/postgres",
  BENCH_PG_READONLY_URL: "postgres://bench_ro:pw@127.0.0.1:1/postgres",
};
const SUBSCRIPTION_ENV = { ...DB_ENV, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-fake" };
const NOT_CLAUDE_CODE =
  "does not run Claude Code, the only harness a Claude subscription token may serve";
const TEMPLATE_ENV = { GROK_URL: "u", GROK_SHA256: "s", AGY_URL: "u", AGY_SHA256: "s" };
const SUBPROCESS_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 20;
const HANG_BOUND_MS = 2_000;

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-2a-cli-"));
for (const name of ["agents.toml", "profiles.toml", "pricing.toml"]) {
  await copyFile(path.join(REPO, name), path.join(root, name));
}
afterAll(() => rm(root, { recursive: true, force: true }));

const refuse = (what: string) => (): Promise<never> =>
  Promise.reject(new Error(`the test must not ${what}`));
const NO_SANDBOX: SandboxRunner = {
  create: refuse("create a sandbox"),
  copyIn: refuse("copy into a sandbox"),
  exec: refuse("run in a sandbox"),
  extractFile: refuse("read from a sandbox"),
  destroy: refuse("destroy a sandbox"),
};
const OFFLINE: Partial<CliPorts> = {
  env: {},
  rootDir: root,
  fetch: refuse("reach the network"),
  exec: refuse("run a host tool"),
  sandbox: NO_SANDBOX,
  openDatabase: refuse("open a database"),
};

async function cli(argv: readonly string[], overrides: Partial<CliPorts> = {}) {
  const lines: string[] = [];
  const ports = { ...hostPorts(), ...OFFLINE, ...overrides };
  const code = await runCli(argv, (line) => lines.push(line), ports);
  return { code, text: lines.join("\n") };
}

const TASK: TaskSpec = {
  id: brand(isTaskId, "cli:1"),
  track: "functional",
  dbId: brand(isDbId, "cli_db"),
  dialect: "postgres",
  question: "How many rows?",
  evidence: null,
  goldSql: ["SELECT 1"],
  baselineSql: null,
  difficulty: "simple",
  featureTags: [],
  efficiencyEligible: false,
  profiles: ["smoke"],
  source: { repo: "fixture", path: "cli", id: "1" },
};

describe("refusals", () => {
  test.each([
    [["bogus"], {}, 2, "expected one of prepare|setup-sandboxes|verify-scorer|run|grade|report"],
    [["grade", "--run", "x"], {}, 2, "env: BENCH_PG_ADMIN_URL and BENCH_PG_READONLY_URL"],
    [["run", "--agents", "nobody"], {}, 2, "argv: --agents: expected one of claude-code, codex"],
    [
      ["run", "--agents", "claude", "--augmentation", "x"],
      {},
      2,
      "--augmentation: expected one of raw",
    ],
    [["run", "--agents", "claude", "--profile", "core"], DB_ENV, 1, "belongs to profile core"],
    [["run", "--agents", "claude", "--tracks", "2,3"], DB_ENV, 1, "on dirty_schema, warehouse"],
    [["run", "--agents", "claude", "--tracks", "1"], DB_ENV, 2, "agent claude needs this key"],
    [
      ["run", "--agents", "claude"],
      DB_ENV,
      2,
      "env: ANTHROPIC_API_KEY: agent claude needs this key",
    ],
    [["run", "--agents", "claude"], SUBSCRIPTION_ENV, 2, `agent claude ${NOT_CLAUDE_CODE}`],
    [["run", "--agents", "claude-code,pi"], SUBSCRIPTION_ENV, 2, `agent pi ${NOT_CLAUDE_CODE}`],
    [["setup-sandboxes", "--agents", "nobody"], TEMPLATE_ENV, 2, "argv: --agents: expected one of"],
    [["setup-sandboxes"], TEMPLATE_ENV, 2, "env: HERMES_REF: expected the template build inputs"],
  ] as const)("%j exits %#", async (argv, env, code, message) => {
    await writeTaskManifest(path.join(root, "data/tasks.jsonl"), [TASK]);
    const result = await cli(argv, { env });
    expect(result.text).toContain(message);
    expect(result.code).toBe(code);
  });

  test("under a subscription token a Claude Code agent passes the credential check", async () => {
    await writeTaskManifest(path.join(root, "data/tasks.jsonl"), [TASK]);
    const reached = await cli(["run", "--agents", "claude-code"], { env: SUBSCRIPTION_ENV }).then(
      (result) => result.text,
      (error: unknown) => String(error),
    );
    expect(reached).toBe("Error: the test must not open a database");
  });

  test("run before prepare and report before grade say which command comes first", async () => {
    const empty = await mkdtemp(path.join(root, "empty-"));
    for (const name of ["agents.toml", "profiles.toml", "pricing.toml"]) {
      await copyFile(path.join(REPO, name), path.join(empty, name));
    }
    const early = await cli(["run", "--agents", "claude"], { rootDir: empty, env: DB_ENV });
    expect(early.text).toContain("data/tasks.jsonl is missing; run sqlbench prepare first");
    expect(early.code).toBe(1);
    await writeRunConfig(path.join(empty, RUN_FILES.config), {
      runId: brand(isRunId, "ungraded"),
      startedAtIso: "2026-12-11T10:00:00Z",
      executionProfile: "smoke",
      accessMode: "live-db",
      augmentation: { profile: "raw", digestSha256: "0".repeat(64) },
      agents: [],
      manifestSha256: "0".repeat(64),
      pricingSha256: "0".repeat(64),
      sbxVersion: "not used",
      templateDigest: "not used",
      harnessVersions: {},
      dbSettings: {},
      anthropicCredential: null,
    });
    const ungraded = await cli(["report", "--run", "."], { rootDir: empty });
    expect(ungraded.text).toContain("has no grades; run sqlbench grade first");
    expect(ungraded.code).toBe(1);
  });
});

describe("gate verbs", () => {
  test("query reads the gate URL and token from the environment", async () => {
    const sent: string[] = [];
    const fetch: FetchFn = async (request) => {
      sent.push(`${request.method} ${request.url} ${await request.text()}`);
      const value = {
        columns: ["n"],
        rows: [["7"]],
        truncated: false,
        execMs: 2,
        queriesRemaining: 4,
      };
      return Response.json({ ok: true, value });
    };
    const env = { SQLBENCH_GATE_URL: "http://gate.test:81/", SQLBENCH_TRIAL_TOKEN: TOKEN };
    const answered = await cli(["query", "SELECT 7 AS n"], { env, fetch });
    expect(sent).toEqual([`POST http://gate.test:81/db/${TOKEN}/query {"sql":"SELECT 7 AS n"}`]);
    expect([answered.code, answered.text]).toEqual([0, "n\n-\n7\n(1 row, 2 ms, 4 queries left)"]);
    const unset = await cli(["submit", "SELECT 1"], { fetch });
    expect([unset.code, sent.length]).toEqual([1, 1]);
  });

  test("importing the CLI does not load the SQL parser, whose WASM file a sandbox lacks", () => {
    const script = `await import(${JSON.stringify(path.join(REPO, "src/cli.ts"))});
      console.log(Object.keys(require.cache).filter((file) => file.includes("libpg-query")).length);`;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: REPO,
      timeout: SUBPROCESS_TIMEOUT_MS,
    });
    expect(child.stdout.toString().trim()).toBe("0");
  });
});

describe("setup-sandboxes", () => {
  const env = { ...TEMPLATE_ENV, HERMES_REF: "v1" };
  const tools = (arch: string, failing = "") => {
    const calls: (readonly string[])[] = [];
    const exec: CliPorts["exec"] = ({ argv }) => {
      calls.push(argv);
      const stdout = argv[0] === "docker" ? `${arch}\n` : "";
      const exitCode = argv.includes(failing) ? 1 : 0;
      return Promise.resolve({ exitCode, stdout, stderr: exitCode === 0 ? "" : "docker is down" });
    };
    return { calls, exec };
  };

  test.each([
    ["arm64", "bun-linux-arm64"],
    ["amd64", "bun-linux-x64"],
  ])("docker arch %s compiles the gate binary for %s", async (arch, target) => {
    const { calls, exec } = tools(arch);
    const built = await cli(["setup-sandboxes"], { env, exec });
    const binary = path.join(root, ".cache/sandbox", `sqlbench-${target}`);
    const cert = path.join(root, ".cache/gateway/sqlbench-gateway-ca.crt");
    const compile = ["build", "--compile", `--target=${target}`, path.join(REPO, "src/cli.ts")];
    expect(calls).toEqual([
      ["docker", "version", "--format", "{{.Server.Arch}}"],
      [process.execPath, ...compile, "--outfile", binary],
      [
        "bash",
        path.join(REPO, "sandbox-kit/build-template.sh"),
        binary,
        cert,
        "sqlbench-agents:v1",
      ],
    ]);
    expect(await Bun.file(cert).text()).toStartWith("-----BEGIN CERTIFICATE-----");
    expect(built.text).toContain(`sqlbench-agents:v1 with gate binary ${binary} (${target})`);
    expect(built.code).toBe(0);
  });

  test("an unknown architecture or a failing tool stops before the template build", async () => {
    const unknown = tools("riscv64");
    const refused = await cli(["setup-sandboxes"], { env, exec: unknown.exec });
    expect([refused.code, unknown.calls.length]).toEqual([2, 1]);
    expect(refused.text).toContain("riscv64 has no bun compile target");
    const broken = tools("arm64", "--compile");
    const failed = await cli(["setup-sandboxes"], { env, exec: broken.exec });
    expect([failed.code, broken.calls.length]).toEqual([1, 2]);
    expect(failed.text).toContain("exited 1: docker is down");
  });
});

describe("prepare", () => {
  test("a failed prepare still closes the adapter and the admin", async () => {
    const closed: string[] = [];
    const close = (name: string) => () => {
      closed.push(name);
      return Promise.resolve();
    };
    const unused = refuse("query the database");
    const adapter: DialectAdapter = {
      dialect: "postgres",
      parseAndValidateSelect: unused,
      introspectSchema: unused,
      executeReadOnly: unused,
      explainOnly: unused,
      profileEfficiency: unused,
      evalOnSyntheticInstance: unused,
      close: close("adapter"),
    };
    const admin: DatabaseAdmin = { buildDatabase: unused, close: close("admin") };
    const openDatabase = (): Promise<{ adapter: DialectAdapter; admin: DatabaseAdmin }> =>
      Promise.resolve({ adapter, admin });
    const argv = ["prepare", "--corpus-dir", "no-such-corpus", "--tracks", "1"];
    const failure = await cli(argv, { env: DB_ENV, openDatabase }).then(
      () => "prepared",
      (error: unknown) => String(error),
    );
    expect(failure).toContain("no-such-corpus");
    expect(closed.sort()).toEqual(["adapter", "admin"]);
  });

  test("the downloader gives up at its timeout and writes only a complete answer", async () => {
    const dest = path.join(root, "download.bin");
    const hanging: FetchFn = (request) =>
      new Promise((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason));
      });
    const startNs = Bun.nanoseconds();
    const stalled = createDownloader(hanging, DOWNLOAD_TIMEOUT_MS)("https://mirror.test/a", dest);
    expect(await stalled.then(() => "downloaded", String)).toContain("TimeoutError");
    expect((Bun.nanoseconds() - startNs) / 1e6).toBeLessThan(HANG_BOUND_MS);
    const denied = createDownloader(
      () => Promise.resolve(new Response("no", { status: 403 })),
      1e3,
    );
    expect(await denied("https://mirror.test/a", dest).then(() => "ok", String)).toContain(
      "HTTP 403",
    );
    expect(await Bun.file(dest).exists()).toBe(false);
    const served = createDownloader(() => Promise.resolve(new Response("zip bytes")), 1e3);
    await served("https://mirror.test/a", dest);
    expect(await Bun.file(dest).text()).toBe("zip bytes");
  });
});
