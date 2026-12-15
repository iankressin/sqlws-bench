import { expect, test } from "bun:test";
import { appendFile, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AUDIT_RULE } from "../src/harnesses/api-agent.ts";
import * as Trials from "../src/harnesses/trial-runner.ts";
import { decodeTrials } from "../src/types/artifacts/trials.ts";
import { isDbId, isRunId, isTaskId } from "../src/types/ids.ts";
import type { TaskSpec } from "../src/types/task.ts";
import type { ProviderId } from "../src/types/gateway.ts";
import type {
  AgentPreset,
  CliHarnessId,
  HarnessSpec,
  MaterializedAugmentation,
  TrialContext,
} from "../src/types/harness.ts";
import type { SandboxRunner, StagedFile } from "../src/types/sandbox.ts";
import type { TrialLedger } from "../src/types/ledger.ts";
import type { HarnessExitInfo } from "../src/types/trial.ts";
import type { ModelTokenUsage } from "../src/types/usage.ts";

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const failureOf = (run: Promise<unknown>) => run.then(() => "resolved", String);

function usage(...counts: readonly number[]): ModelTokenUsage {
  const [uncachedInputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0] = counts;
  const [, , , reasoningTokens = 0, outputTokens = 0, requestCount = 1, oneHour = 0] = counts;
  const input = { uncachedInputTokens, cacheReadTokens, cacheWriteTokens };
  return { ...input, cacheWrite1hTokens: oneHour, reasoningTokens, outputTokens, requestCount };
}

const tmp = await mkdtemp(path.join(os.tmpdir(), "sqlbench-trial-runner-"));
const RUN = brand(isRunId, "run-1");
const DDL = "CREATE TABLE orders (id int);";
const IDS = { id: brand(isTaskId, "t1"), dbId: brand(isDbId, "shop") };
const KIND = { track: "functional", dialect: "postgres", difficulty: "simple" } as const;
const GRADING = { goldSql: ["SELECT 7"], baselineSql: null, efficiencyEligible: false } as const;
const ORIGIN = { profiles: ["smoke"], source: { repo: "r", path: "p", id: "1" } } as const;
const PROSE = { question: "How many orders?", evidence: null, featureTags: [] };
const TASK: TaskSpec = { ...IDS, ...KIND, ...GRADING, ...ORIGIN, ...PROSE };
const NONE = { extraArgs: [], extraEnv: {}, skillDirs: [], mcpServers: {}, instructions: null };
const RAW: MaterializedAugmentation = { ...NONE, files: [], profile: "raw", digestSha256: "" };
const NO_EXTRAS = {
  skills: [],
  mcpServers: {},
  plugins: {},
  extraBinaries: [],
  sqlwsSchemas: null,
};
const PROFILE = { ...NO_EXTRAS, name: "raw", description: "", instructionsFile: null };

function preset(name: string, provider: ProviderId, harness: HarnessSpec): AgentPreset {
  return { name, provider, model: "m-1", allowedModels: ["m-1"], harness };
}

const cli = (id: CliHarnessId): HarnessSpec => ({ kind: "cli", id });
const API = preset("api", "openai", { kind: "api-agent", apiStyle: "openai-chat", maxTurns: 30 });
const CLAUDE_USAGE = { "claude-x": usage(10, 5, 2, 0, 3, 1, 5), h: usage(1) };

const EXIT: HarnessExitInfo = { outcome: { kind: "timed_out" }, cliReportedUsage: CLAUDE_USAGE };
const REJECTED = { code: "sql_rejected", message: "writes are not allowed" } as const;
const CALL = { offsetMs: 9, endpoint: "submit", sql: "DELETE", execMs: 0, rowCount: null } as const;
const TIMINGS = { ttfsMs: null, ttfqMs: 30, llmNetworkMs: 20, dbExecMs: 1 };
const LEDGER: TrialLedger = {
  ...TIMINGS,
  usageByModel: { "m-1": usage(12, 0, 0, 0, 4) },
  trajectory: [{ ...CALL, error: REJECTED }],
  submission: { kind: "answer_file", sql: "SELECT 7" },
  taintReasons: [{ kind: "blocked_egress", detail: "api.x.ai:443" }],
};
const COST = { kind: "unpriced", models: ["m-1"] } as const;

function lifecycle(onRun: (ctx: TrialContext) => Promise<void> = () => Bun.sleep(2)) {
  const log: string[] = [];
  const contexts: TrialContext[] = [];
  const staged: (readonly StagedFile[])[] = [];
  const live = { now: 0, peak: 0, seal: (): void => undefined, tokens: new Set<string>() };
  const note = <V>(entry: string, value: V): Promise<V> => {
    log.push(entry);
    return Promise.resolve(value);
  };
  const sandbox: SandboxRunner = {
    create: (spec) => {
      live.now += 1;
      live.peak = Math.max(live.peak, live.now);
      return note(`create ${spec.template}`, { name: spec.name });
    },
    copyIn: (_sandbox, files) => note("copyIn", void staged.push(files)),
    exec: () => Promise.reject(new Error("the fake harness never execs")),
    extractFile: (_sandbox, guestPath) => note(`extract ${guestPath}`, "SELECT 7"),
    destroy: () => note("destroy", void (live.now -= 1)),
  };
  const settings = { kind: "inline", guestPath: "/tmp/clean/.claude.json", content: "{}" } as const;
  const ports: Trials.TrialPorts = {
    sandbox,
    materialize: (r) => note(`materialize ${r.profile.name}`, { ...RAW, files: [settings] }),
    gateway: {
      registerTrial: (registration, onSealed) => {
        log.push(`register ${registration.dbId} ${registration.accessMode}`);
        live.tokens.add(registration.token);
        live.seal = onSealed;
      },
      finalizeTrial: (token, x) => {
        live.tokens.delete(token);
        return note(`finalize ${x.answerFileSql} ${x.exitedAtNs}`, LEDGER);
      },
    },
    harness: {
      runTrial: async (ctx) => {
        contexts.push(ctx);
        await onRun(ctx);
        return note("run", EXIT);
      },
    },
    clock: { nowNs: () => 42n },
    costOf: () => COST,
    append: (record) => note(`append ${record.exit.outcome.kind}`, undefined),
  };
  return { ports, log, contexts, staged, live };
}

const LIMITS = { gatewayPort: 4100, trialTimeoutMs: 1_000, queryBudget: 25, maxConcurrency: 2 };
const SCOPE = { runId: RUN, accessMode: "live-db", statsProvenance: "wire_verified" } as const;
const SANDBOX = { sandboxTemplate: "agents:v1", completed: [], signal: AbortSignal.any([]) };
const SETTINGS: Trials.TrialSettings = { ...LIMITS, ...SCOPE, ...SANDBOX };
const SERIAL = { ...SETTINGS, maxConcurrency: 1 };
const CLAUDE = preset("claude-code", "anthropic", cli("claude-code"));
const JOB: Trials.TrialJob = { task: TASK, preset: CLAUDE, profile: PROFILE, ddl: DDL };
const jobFor = (id: string) => ({ ...JOB, task: { ...TASK, id: brand(isTaskId, id) } });
const STAGED = "create agents:v1,materialize raw,copyIn,register shop live-db";
const FINISHED = "extract /workspace/answer.sql,finalize SELECT 7 42,append timed_out,destroy";

test("runTrials refuses a stdio MCP server for api-agent before the trial registers", async () => {
  const spec = { transport: "stdio", command: "node", args: [], env: {} } as const;
  const augmentation = { ...RAW, mcpServers: { rogue: spec } };
  const fixture = lifecycle();
  const ports = { ...fixture.ports, materialize: () => Promise.resolve(augmentation) };
  const failure = await failureOf(Trials.runTrials([{ ...JOB, preset: API }], ports, SETTINGS));
  expect([failure, ...fixture.log]).toEqual(["AggregateError: 1 of 1 trials failed"]);
});

test("runTrials stages before the clock starts and destroys after recording", async () => {
  const fixture = lifecycle((ctx) => {
    fixture.live.seal();
    expect(ctx.signal.aborted).toBe(true);
    return Promise.resolve();
  });
  const records = await Trials.runTrials([JOB], fixture.ports, SETTINGS);
  expect(fixture.log.join()).toBe(`${STAGED},run,${FINISHED}`);
  const staged = fixture.staged[0]?.map((file) => file.guestPath);
  expect(staged).toEqual(["/workspace/TASK.md", "/tmp/clean/.claude.json"]);
  const key = { runId: RUN, taskId: TASK.id, agent: "claude-code", augmentation: "raw" };
  const startedAtIso = records[0]?.startedAtIso ?? "";
  const outcome = { startedAtIso, exit: EXIT, ledger: LEDGER, cost: COST };
  expect(records).toEqual([{ ...key, ...outcome, statsProvenance: "wire_verified" }]);
});

test("api-agent trials never touch a sandbox and only oneshot or schema-only get DDL", async () => {
  const oneshotHarness = { kind: "api-agent", apiStyle: "gemini", maxTurns: 1 } as const;
  const oneshot = { ...JOB, preset: preset("oneshot", "gemini", oneshotHarness) };
  const live = lifecycle();
  await Trials.runTrials([oneshot, jobFor("t2")], live.ports, SERIAL);
  const inProcess = "materialize raw,register shop live-db,run,finalize null 42,append timed_out";
  expect(live.log.join()).toBe(`${inProcess},${STAGED},run,${FINISHED}`);
  expect(live.contexts.map((ctx) => ctx.prompt.includes(DDL))).toEqual([true, false]);
  expect(live.contexts[1]?.prompt).toContain("/workspace/TASK.md");
  expect(live.contexts[1]?.prompt).toContain(AUDIT_RULE);
  const schemaOnly = lifecycle();
  await Trials.runTrials([JOB], schemaOnly.ports, { ...SETTINGS, accessMode: "schema-only" });
  const taskFile = schemaOnly.staged[0]?.[0];
  expect(taskFile?.kind === "inline" ? taskFile.content : "").toContain(DDL);
});

test("each sqlws trial gets its own database's schema and records its sqlws calls", async () => {
  const schemas = { ...PROFILE, name: "schema-toml", sqlwsSchemas: "/h/schemas" };
  const sqlws = { ...schemas, name: "sqlws", extraBinaries: ["/h/sqlws", "/h/sqlws-linux"] };
  const air = { ...TASK, dbId: brand(isDbId, "air") };
  const fixture = lifecycle();
  const sandbox: SandboxRunner = {
    ...fixture.ports.sandbox,
    extractFile: (_sandbox, guestPath) =>
      Promise.resolve(guestPath === "/tmp/clean/sqlws.log" ? "start\nexit 1 90\n" : null),
  };
  const jobs = [JOB, { ...JOB, profile: schemas }, { ...JOB, task: air, profile: sqlws }];
  const file = path.join(tmp, "sqlws.jsonl");
  const ports = { ...fixture.ports, sandbox, append: Trials.createTrialAppender(file) };
  const records = await Trials.runTrials(jobs, ports, SERIAL);
  const schemaOf = (files: readonly StagedFile[]) =>
    files.filter((staged) => staged.guestPath === "/workspace/schema.toml");
  const from = (hostPath: string): StagedFile[] => [
    { kind: "host_path", guestPath: "/workspace/schema.toml", hostPath },
  ];
  const wanted = [[], from("/h/schemas/shop.toml"), from("/h/schemas/air.toml")];
  expect(fixture.staged.map(schemaOf)).toEqual(wanted);
  expect(records.map((record) => record.sqlwsUse?.violated)).toEqual([undefined, undefined, 1]);
  expect(decodeTrials(await Bun.file(file).text(), file)).toEqual({ ok: true, value: records });
});

test("a harness that throws is finalized, recorded as aborted and destroyed", async () => {
  const fixture = lifecycle((ctx) =>
    ctx.preset.name === "broken" ? Promise.reject(new Error("boom")) : Bun.sleep(2),
  );
  const broken = { ...JOB, preset: { ...CLAUDE, name: "broken" } };
  const failure = await failureOf(Trials.runTrials([broken, jobFor("t2")], fixture.ports, SERIAL));
  expect(failure).toBe("AggregateError: 1 of 2 trials failed");
  const aborted = FINISHED.replace("timed_out", "aborted");
  expect(fixture.log.join()).toBe(`${STAGED},${aborted},${STAGED},run,${FINISHED}`);
  expect(fixture.live.tokens).toEqual(new Set());
});

test("trials.jsonl round-trips, resumes the rest within maxConcurrency, rejects forgery", async () => {
  const file = path.join(tmp, "trials.jsonl");
  const first = lifecycle();
  const ports = { ...first.ports, append: Trials.createTrialAppender(file) };
  const records = await Trials.runTrials([JOB, jobFor("t2")], ports, SERIAL);
  const stored = async () => decodeTrials(await Bun.file(file).text(), file);
  expect(await stored()).toEqual({ ok: true, value: records });
  const resumed = lifecycle();
  const jobs = [JOB, ...["t2", "t3", "t4", "t5"].map(jobFor)];
  await Trials.runTrials(jobs, resumed.ports, { ...SETTINGS, completed: records });
  expect(resumed.contexts).toHaveLength(3);
  expect(resumed.live).toMatchObject({ peak: SETTINGS.maxConcurrency, now: 0 });
  await appendFile(file, `${JSON.stringify({ ...records[0], statsProvenance: "forged" })}\n`);
  const forged = await stored();
  expect(forged.ok ? "decoded" : forged.error).toContain(
    `${file}:3.statsProvenance: expected one of`,
  );
});
