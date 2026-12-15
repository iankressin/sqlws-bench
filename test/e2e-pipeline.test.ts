import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hostPorts, runCli } from "../src/cli.ts";
import type { CliPorts } from "../src/cli/context.ts";
import { writeTaskManifest } from "../src/corpus/manifest.ts";
import { createPostgresAdmin } from "../src/dialects/postgres/index.ts";
import { UPSTREAM_BASES } from "../src/gateway/server.ts";
import { readRunFile, RUN_FILES } from "../src/grader/run-files.ts";
import { runGateClient } from "../src/sandbox/gate-client.ts";
import { isDbId, isTaskId } from "../src/types/ids.ts";
import type { TaskSpec } from "../src/types/task.ts";
import type { StatsProvenance } from "../src/types/trial.ts";
import type { SandboxRunner } from "../src/types/sandbox.ts";

const CONTAINER = `sqlbench-test-2a-${process.pid}`;
const INIT_SCRIPT = path.resolve(import.meta.dir, "../infra/postgres-init.sql");
const ADMIN_PASSWORD = "admin_test_password";
const RO_PASSWORD = "ro_test_password";
const CONTAINER_READY_TIMEOUT_MS = 60_000;
const READY_POLL_INTERVAL_MS = 250;
const SETUP_TIMEOUT_MS = 120_000;
const E2E_TEST_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 60_000;
const NS_PER_MS = 1_000_000;
const ORDER_ROWS = 30_000;
const REAL_KEY = "real-anthropic-key";
const REAL_TOKEN = "sk-ant-oat01-real-subscription";
const TEMPLATE_DIGEST = `sha256:${"ab".repeat(32)}`;
const DOCKER_RUN = [
  ...`docker run -d --pull never --name ${CONTAINER} -p 127.0.0.1::5432 -e`.split(" "),
  "POSTGRES_INITDB_ARGS=--locale-provider=builtin --builtin-locale=C.UTF-8 --locale=C.UTF-8",
  `--volume=${INIT_SCRIPT}:/docker-entrypoint-initdb.d/00-sqlbench-roles.sql:ro`,
  ...`-e POSTGRES_USER=bench_admin -e POSTGRES_PASSWORD=${ADMIN_PASSWORD}`.split(" "),
  ...`-e BENCH_PG_RO_PASSWORD=${RO_PASSWORD} postgres:17 -c shared_buffers=32MB`.split(" "),
  ..."-c max_connections=20 -c autovacuum=off -c max_parallel_workers_per_gather=0".split(" "),
];

// Alice placed the only order on 2024-03-05, and she has three orders in all.
const FIXTURE_SQL = `
CREATE TABLE customer (cid integer PRIMARY KEY, name text NOT NULL);
CREATE TABLE orders (oid integer PRIMARY KEY, cid integer NOT NULL REFERENCES customer (cid),
  placed date NOT NULL);
CREATE INDEX orders_placed ON orders (placed);
INSERT INTO customer VALUES (1, 'Alice'), (2, 'Bob'), (3, 'Carol');
INSERT INTO orders SELECT g, 2 + g % 2, DATE '2020-01-01' + g % 1000 FROM generate_series(1, ${ORDER_ROWS}) g;
INSERT INTO orders VALUES (${ORDER_ROWS + 1}, 1, DATE '2024-03-05'),
  (${ORDER_ROWS + 2}, 1, DATE '2023-01-01'), (${ORDER_ROWS + 3}, 1, DATE '2023-01-02');
`;
const JOINED = "SELECT c.name FROM orders o JOIN customer c ON c.cid = o.cid";
const GOLD_SQL = `${JOINED} WHERE o.placed::text = '2024-03-05'`;
const SUBMISSIONS: Readonly<Record<string, string>> = {
  "model-a": `${JOINED} WHERE o.placed = DATE '2024-03-05'`,
  "model-b": `${JOINED} WHERE EXTRACT(YEAR FROM o.placed) = 2024 AND EXTRACT(DOY FROM o.placed) = 65`,
  "model-c": "SELECT 'Alice'",
  "model-d": `${JOINED} JOIN orders again ON again.cid = c.cid WHERE o.placed = DATE '2024-03-05'`,
  "model-f": "SELECT 1 AS one",
};
const SQL_A = SUBMISSIONS["model-a"] ?? "";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const DB = brand(isDbId, "e2e_shop");
const TASK: TaskSpec = {
  id: brand(isTaskId, "e2e:orders:1"),
  track: "warehouse",
  dbId: DB,
  dialect: "postgres",
  question: "Which customer placed an order on 2024-03-05? Return the customer name.",
  evidence: null,
  goldSql: [GOLD_SQL],
  baselineSql: null,
  difficulty: "simple",
  featureTags: [],
  efficiencyEligible: true,
  profiles: ["smoke", "full"],
  source: { repo: "fixture", path: "e2e", id: "1" },
};

const apiAgent = (name: string): string => `[agents.${name}]
kind = "api-agent"
provider = "anthropic"
api_style = "anthropic-messages"
model = "model-${name}"
max_turns = 5
`;
const AGENTS_TOML = `trial_timeout_ms = 60000
query_budget = 5
${["a", "b", "c", "d", "f"].map(apiAgent).join("")}
[agents.e]
kind = "cli"
harness = "claude-code"
provider = "anthropic"
model = "model-e"
`;
const priced = (model: string): string => `[models."model-${model}"]
input = 1.0
cache_read = 0.1
cache_write = 1.25
cache_write_1h = 2.0
reasoning = 5.0
output = 5.0
as_of = "2026-12-11"
source = "fixture"
`;
const PRICING_TOML = ["a", "b", "c", "d", "e", "f"].map(priced).join("");
// Seven databases at four pooled connections each are more than the 20-connection server takes.
const EXTRA_TASKS = [1, 2, 3, 4, 5, 6, 7].map((n): TaskSpec => {
  const [id, dbId] = [brand(isTaskId, `e2e:extra:${n}`), brand(isDbId, `e2e_extra_${n}`)];
  return { ...TASK, id, dbId, goldSql: ["SELECT 1 AS one"], profiles: ["core"] };
});

async function stored<K extends Parameters<typeof readRunFile>[1]>(dir: string, kind: K) {
  const read = await readRunFile(dir, kind);
  if (!read.ok) throw new Error(read.error.message);
  return read.value;
}

function sh(argv: readonly string[]): string {
  const { stdout, stderr, exitCode } = Bun.spawnSync([...argv], { stderr: "pipe" });
  if (exitCode !== 0) throw new Error(`${argv.join(" ")} exited ${exitCode}: ${stderr.toString()}`);
  return stdout.toString().trim();
}

// The fake provider answers the first call with an exploratory query and the second with the
// model's submission. It records each API key it is sent.
const keysSeen = new Set<string | null>();
const llm = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    keysSeen.add(request.headers.get("x-api-key"));
    const body: unknown = await request.json();
    const read = (key: string): unknown =>
      typeof body === "object" && body !== null ? Reflect.get(body, key) : undefined;
    const model = String(read("model"));
    const messages = read("messages");
    const explored = model === "model-f" || (Array.isArray(messages) && messages.length > 1);
    const sql = explored ? (SUBMISSIONS[model] ?? "") : "SELECT count(*) FROM orders";
    const name = explored ? "submit_sql" : "run_sql";
    const content = [{ type: "tool_use", id: `call-${name}`, name, input: { sql } }];
    const usage = { input_tokens: 100, output_tokens: 20 };
    return Response.json({ type: "message", role: "assistant", model, content, usage });
  },
});

// Stands in for the claude CLI inside a sandbox: one call to a model the trial may not use, one
// CONNECT to a host the gateway does not proxy, then a submission through the real gate client.
const guest = { modelStatus: 0, egress: "", gateOutput: "", staged: 0, destroyed: 0 };
async function guestAgent(env: Readonly<Record<string, string>>): Promise<number> {
  const host = (key: string): string =>
    (env[key] ?? "").replace("host.docker.internal", "127.0.0.1");
  const token = env["SQLBENCH_TRIAL_TOKEN"] ?? "";
  const headers = { "content-type": "application/json", "x-api-key": token };
  const forged = JSON.stringify({ model: "model-forbidden", messages: [] });
  const call = { method: "POST", headers, body: forged };
  guest.modelStatus = (await fetch(`${host("ANTHROPIC_BASE_URL")}/v1/messages`, call)).status;
  const blocked = fetch("https://example.com/", { proxy: host("HTTPS_PROXY") });
  guest.egress = await blocked.then(
    (response) => `answered ${response.status}`,
    () => "refused",
  );
  return runGateClient({
    argv: ["submit", SQL_A],
    gateUrl: host("SQLBENCH_GATE_URL"),
    token,
    fetch,
    readFile: () => Promise.reject(new Error("the guest submits inline SQL")),
    write: (text) => void (guest.gateOutput += text),
  });
}

const sandbox: SandboxRunner = {
  create: (spec) => Promise.resolve({ name: spec.name }),
  copyIn: (_handle, files) => {
    guest.staged += files.length;
    return Promise.resolve();
  },
  exec: async (_handle, command) => {
    const probing = command.argv.includes("--version");
    if (probing) command.stdout(new TextEncoder().encode("2.1.346 (Claude Code)\n"));
    return { kind: "exited", exitCode: probing ? 0 : await guestAgent(command.env) };
  },
  extractFile: () => Promise.resolve(null),
  destroy: () => {
    guest.destroyed += 1;
    return Promise.resolve();
  },
};

const sbxAnswers: Readonly<Record<string, string>> = {
  version: "sbx version v0.56.0 fixture",
  template: `NAME TAG DIGEST\nsqlbench-agents v1 ${TEMPLATE_DIGEST}`,
};
const exec: CliPorts["exec"] = ({ argv }) => {
  const stdout = argv[0] === "sbx" ? sbxAnswers[argv[1] ?? ""] : undefined;
  const failed = { exitCode: 1, stdout: "", stderr: `the test runs no ${argv.join(" ")}` };
  return Promise.resolve(stdout === undefined ? failed : { exitCode: 0, stdout, stderr: "" });
};

setDefaultTimeout(E2E_TEST_TIMEOUT_MS);

describe("run, grade and report against postgres:17", () => {
  let root = "";
  let ports: CliPorts = hostPorts();
  const output: string[] = [];
  const cli = (...argv: string[]): Promise<number> =>
    Promise.resolve(runCli(argv, (line) => output.push(line), ports));
  const runDirs = async (): Promise<string[]> =>
    (
      await Array.fromAsync(
        new Bun.Glob("*").scan({ cwd: path.join(root, "runs"), onlyFiles: false }),
      )
    )
      .sort()
      .map((name) => path.join(root, "runs", name));

  beforeAll(async () => {
    sh(DOCKER_RUN);
    const hostPort = sh(["docker", "port", CONTAINER, "5432"]).split("\n")[0] ?? "";
    const adminUrl = `postgres://bench_admin:${ADMIN_PASSWORD}@${hostPort}/postgres`;
    const readOnlyUrl = `postgres://bench_ro:${RO_PASSWORD}@${hostPort}/postgres`;
    // The entrypoint runs the init script on a server without TCP, so TCP means the roles exist.
    const deadline = Bun.nanoseconds() + CONTAINER_READY_TIMEOUT_MS * NS_PER_MS;
    while (Bun.spawnSync(["docker", "exec", CONTAINER, "pg_isready", "-h", "localhost"]).exitCode) {
      if (Bun.nanoseconds() > deadline) throw new Error(`${CONTAINER} never accepted TCP`);
      await Bun.sleep(READY_POLL_INTERVAL_MS);
    }
    root = await mkdtemp(path.join(os.tmpdir(), "sqlbench-2a-e2e-"));
    const script = path.join(root, "fixture.sql");
    await writeFile(script, FIXTURE_SQL);
    const admin = createPostgresAdmin({ adminUrl, readOnlyUrl });
    const built = await admin.buildDatabase(DB, [script], BUILD_TIMEOUT_MS);
    if (!built.ok) throw new Error(`buildDatabase failed: ${built.error.message}`);
    for (const extra of EXTRA_TASKS) await admin.buildDatabase(extra.dbId, [], BUILD_TIMEOUT_MS);
    await writeFile(path.join(root, "agents.toml"), AGENTS_TOML);
    await writeFile(path.join(root, "pricing.toml"), PRICING_TOML);
    await writeFile(
      path.join(root, "profiles.toml"),
      '[profiles.raw]\ndescription = "Baseline."\n',
    );
    await writeTaskManifest(path.join(root, "data/tasks.jsonl"), [TASK, ...EXTRA_TASKS]);
    const env = {
      BENCH_PG_ADMIN_URL: adminUrl,
      BENCH_PG_READONLY_URL: readOnlyUrl,
      ANTHROPIC_API_KEY: REAL_KEY,
    };
    const upstreamBases = { ...UPSTREAM_BASES, anthropic: `http://127.0.0.1:${llm.port}` };
    ports = { ...hostPorts(), env, rootDir: root, sandbox, exec, upstreamBases };
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    sh(["docker", "rm", "-f", "-v", CONTAINER]);
    await llm.stop(true);
    if (root !== "") await rm(root, { recursive: true, force: true });
  });

  test("five agents run through the gateway and are graded and reported", async () => {
    expect(await cli("run", "--agents", "a,b,c,d,e", "--concurrency", "2")).toBe(0);
    const [runDir = ""] = await runDirs();
    const file = (name: string): string => path.join(runDir, name);

    const trials = await stored(runDir, "trials");
    const byAgent = new Map(trials.map((trial) => [trial.agent, trial]));
    expect(trials.map((trial) => trial.statsProvenance)).toEqual(
      new Array<StatsProvenance>(5).fill("wire_verified"),
    );
    const a = byAgent.get("a");
    const metered = { uncachedInputTokens: 200, outputTokens: 40, requestCount: 2 };
    expect(a?.ledger.usageByModel).toMatchObject({ "model-a": metered });
    expect(a?.ledger.submission).toEqual({ kind: "sealed", sql: SQL_A });
    expect(a?.ledger.trajectory.map((entry) => entry.endpoint)).toEqual(["query", "submit"]);
    expect(a?.cost).toEqual({ kind: "priced", usd: 0.0004 });
    expect([...keysSeen]).toEqual([REAL_KEY]);
    expect([guest.modelStatus, guest.egress, guest.gateOutput]).toEqual([
      403,
      "refused",
      "Submitted. The trial is sealed and accepts no further queries.\n",
    ]);
    expect(byAgent.get("e")?.ledger.taintReasons).toEqual([
      { kind: "unauthorized_model", detail: "request for model-forbidden" },
      { kind: "blocked_egress", detail: "example.com:443" },
    ]);
    expect(guest.staged).toBeGreaterThan(0);
    expect(guest.destroyed).toBe(2);

    const config = await stored(runDir, "config");
    const pricingSha256 = new Bun.CryptoHasher("sha256").update(PRICING_TOML).digest("hex");
    expect(config).toMatchObject({
      pricingSha256,
      sbxVersion: "sbx version v0.56.0 fixture",
      templateDigest: TEMPLATE_DIGEST,
      harnessVersions: { "claude-code": "2.1.346" },
      anthropicCredential: "api_key",
    });
    expect(config.dbSettings["server_version"]).toStartWith("17");

    output.length = 0;
    expect(await cli("grade", "--run", runDir)).toBe(0);
    await Bun.write(Bun.stdout, `${output.join("\n")}\n`);
    const timed = output.filter((line) => /: funnel \d+\.\d ms, profile \d+\.\d ms$/.test(line));
    const timedTrials = timed.map((line) => line.split(" ")[1] ?? "").sort();
    expect(timedTrials).toEqual(["a@raw", "b@raw", "c@raw", "d@raw", "e@raw"]);
    const grades = await stored(runDir, "grades");
    const verdicts = Object.fromEntries(
      grades.map(({ agent, correctness, efficiency }) => {
        const error = correctness.stage === "verified_ex" ? null : correctness.error;
        const score = efficiency.kind === "profiled" ? efficiency.bufferScore : efficiency.kind;
        return [agent, { stage: correctness.stage, error, score }];
      }),
    );
    expect(verdicts).toMatchObject({
      a: { stage: "verified_ex", score: 100 },
      b: { stage: "verified_ex" },
      c: { stage: "strict_ex", error: "no_base_table", score: "unverified" },
      d: { stage: "exec_valid", error: "duplicate_rows", score: "unverified" },
      e: { stage: "verified_ex", score: 100 },
    });
    const scoreB = Number(verdicts["b"]?.score);
    expect(scoreB).toBeGreaterThan(0);
    expect(scoreB).toBeLessThan(100);

    expect(await cli("report", "--run", runDir)).toBe(0);
    const markdown = await Bun.file(file("report.md")).text();
    const section = (title: string): string => {
      const start = markdown.indexOf(`## ${title}\n`);
      const end = markdown.indexOf("\n## ", start + 1);
      return start < 0 ? `no section ${title}` : markdown.slice(start, end < 0 ? undefined : end);
    };
    const board = section("Main leaderboard (wire_verified)");
    const rows = board.split("\n").filter((line) => /^\| [a-e]@raw /.test(line));
    expect(rows.map((row) => row.split(" | ").slice(0, 3).join(" "))).toEqual([
      "| a@raw 1 100.0",
      "| b@raw 1 100.0",
      "| c@raw 1 0.0",
      "| d@raw 1 0.0",
      "| e@raw 1 0.0",
    ]);
    expect(section("Tainted trials")).toContain(
      "| e@raw | " +
        `${config.runId} | ${TASK.id} | verified_ex | ` +
        "unauthorized_model: request for model-forbidden; blocked_egress: example.com:443 |",
    );
    expect(section("Run")).toContain("| Tainted trials | 1 |");
    const html = await Bun.file(file("report.html")).text();
    expect(html).toContain("<h2>Tainted trials</h2>");
    expect(html).toContain("a@raw");

    const alone = path.join(root, "runs", "b-alone");
    await cp(runDir, alone, { recursive: true });
    const lineB = (await Bun.file(file(RUN_FILES.trials)).text())
      .split("\n")
      .filter((line) => line.includes('"agent":"b"'));
    await writeFile(path.join(alone, RUN_FILES.trials), `${lineB.join("\n")}\n`);
    const scoreOfB = async (...flags: string[]): Promise<number> => {
      expect(await cli("grade", "--run", alone, ...flags)).toBe(0);
      const [only] = await stored(alone, "grades");
      return only?.efficiency.kind === "profiled" ? only.efficiency.bufferScore : Number.NaN;
    };
    expect(await scoreOfB()).toBeGreaterThan(scoreB);
    expect(await scoreOfB("--compare-runs", runDir)).toBe(scoreB);

    output.length = 0;
    expect(await cli("run", "--agents", "a,b,c,d,e", "--resume", runDir)).toBe(0);
    expect(output.at(-1)).toStartWith("ran 0 of 5 trials");
    expect(await cli("run", "--agents", "a", "--resume", runDir)).toBe(2);
    expect(output.at(-1)).toContain("argv: --resume: the flags, manifest or environment differ");
    expect(await stored(runDir, "trials")).toHaveLength(5);
  });

  test("run reads the schema of more databases than the server could hold pooled at once", async () => {
    output.length = 0;
    expect(await cli("run", "--agents", "f", "--profile", "core")).toBe(0);
    expect(output.at(-1)).toStartWith("ran 7 of 7 trials");
  });

  test("under a subscription token the run records its kind and the sandbox never sees it", async () => {
    const crossed: string[] = [];
    const watched: SandboxRunner = {
      ...sandbox,
      copyIn: (handle, files) => {
        crossed.push(JSON.stringify(files));
        return sandbox.copyIn(handle, files);
      },
      exec: (handle, command) => {
        crossed.push(JSON.stringify([command.argv, command.env, command.cwd]));
        return sandbox.exec(handle, command);
      },
    };
    const env = { ...ports.env, ANTHROPIC_API_KEY: undefined, CLAUDE_CODE_OAUTH_TOKEN: REAL_TOKEN };
    const before = new Set(await runDirs());
    output.length = 0;
    const subscribed = { ...ports, env, sandbox: watched };
    expect(await runCli(["run", "--agents", "e"], (line) => output.push(line), subscribed)).toBe(0);
    const runDir = (await runDirs()).find((dir) => !before.has(dir)) ?? "";
    const config = await stored(runDir, "config");
    const names = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: runDir }));
    const kept = await Promise.all(names.map((name) => Bun.file(path.join(runDir, name)).text()));
    expect([config.anthropicCredential, crossed.length, names.length > 2]).toEqual([
      "subscription",
      3,
      true,
    ]);
    expect([...crossed, ...kept, ...output].filter((text) => text.includes(REAL_TOKEN))).toEqual(
      [],
    );
  });
});
