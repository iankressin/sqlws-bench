import os from "node:os";
import path from "node:path";
import * as Config from "./config.ts";
import { createDownloader, createProcessRunner, readTaskManifest } from "./corpus/manifest.ts";
import { prepareCorpus } from "./corpus/prepare.ts";
import { loadScorerPairs } from "./corpus/scorer-cases.ts";
import { EXPLORATORY_EXEC_CAPS } from "./gateway/db-gate.ts";
import { ensureMitmCa } from "./gateway/mitm-ca.ts";
import { type GatewayOptions, startGatewayServer, UPSTREAM_BASES } from "./gateway/server.ts";
import { gradeRun, verifyScorerAgainstCorpus } from "./grader/pipeline.ts";
import { readGradeRecords } from "./grader/grade-records.ts";
import { openRunDir, readDbSettings, readRunConfig, RUN_FILES } from "./grader/run-files.ts";
import { probeHarnessVersions } from "./harnesses/cli-presets.ts";
import * as Trials from "./harnesses/trial-runner.ts";
import { renderHtml } from "./report/html.ts";
import { renderMarkdown } from "./report/markdown.ts";
import { buildReportStats } from "./report/stats.ts";
import { createAugmentationMaterializer, fsBundleReader } from "./sandbox/augmentation.ts";
import { runGateClient } from "./sandbox/gate-client.ts";
import * as Sbx from "./sandbox/sbx.ts";
import type * as T from "./types.ts";
import type { RunConfigSnapshot } from "./types/run.ts";
import type { SandboxRunner } from "./types/sandbox.ts";
import { isRunId, isTrialToken } from "./types.ts";
import { isMember } from "./types/json.ts";
import { GATE_ENDPOINTS } from "./types/members.ts";

const USAGE = `Usage: sqlbench <command> [flags]
  prepare [--corpus-dir ../corpus] [--tracks 1,2,3,4]
  setup-sandboxes [--agents <list>]
  verify-scorer [--corpus-dir ../corpus]
  run --agents <list> [--profile smoke|core|full] [--augmentation raw|<name>]
      [--mode live-db|schema-only] [--concurrency 4] [--resume <run-dir>] [--allow-unproxied-oauth]
  grade --run <run-dir> [--compare-runs <dir,...>]
  report --run <run-dir>
  query|explain|submit <sql> or -f <file>, inside a sandbox`;
const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const TASKS_FILE = "data/tasks.jsonl";
const RUNS_DIR = "runs";
const CORPUS_CACHE_DIR = ".cache/corpus";
const SCORER_CACHE_DIR = ".cache/scorer";
const GATEWAY_CACHE_DIR = ".cache/gateway";
const GATE_BINARY_DIR = ".cache/sandbox";
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 60_000;
const MAX_PROCESS_ERROR_CHARS = 2_000;
const NOT_USED = "not used";
// The bundle digest depends on the profile alone, so one materialization with this token reads it.
const DIGEST_TOKEN = `trial_${"0".repeat(32)}`;
const CLOCK: T.Clock = { nowNs: () => BigInt(Bun.nanoseconds()) };

type Database = { readonly adapter: T.DialectAdapter; readonly admin: T.DatabaseAdmin };

// rootDir holds the three TOML files, data/, runs/ and .cache/.
export interface CliPorts {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly rootDir: string;
  readonly fetch: T.FetchFn;
  readonly exec: typeof Sbx.execHostTool;
  readonly sandbox: SandboxRunner;
  readonly upstreamBases: GatewayOptions["upstreamBases"];
  readonly openDatabase: (db: T.DialectConnectionConfig) => Promise<Database>;
  readonly interrupt: AbortSignal;
}

interface Cli extends CliPorts {
  readonly write: (line: string) => void;
}
type Command<K extends Config.CliCommand["kind"]> = Extract<Config.CliCommand, { kind: K }>;

// An expected refusal: runCli prints the message and exits 1 without a stack trace.
class CommandError extends Error {
  override readonly name = "CommandError";
}

const at = (cli: Cli, ...parts: readonly string[]): string => path.resolve(cli.rootDir, ...parts);

async function loadSettings(cli: Cli) {
  const read = (name: string): Promise<Uint8Array> => Bun.file(at(cli, name)).bytes();
  const text = async (name: string): Promise<string> => new TextDecoder().decode(await read(name));
  const pricingBytes = await read("pricing.toml");
  const roots = { baseDir: at(cli), homeDir: os.homedir() };
  return {
    ...Config.parseAgentsToml(await text("agents.toml")),
    profiles: Config.parseProfilesToml(await text("profiles.toml"), roots),
    pricing: Config.parsePricingToml(new TextDecoder().decode(pricingBytes)),
    pricingSha256: new Bun.CryptoHasher("sha256").update(pricingBytes).digest("hex"),
  };
}

function pick<V extends { readonly name: string }>(
  known: readonly V[],
  names: readonly string[],
  flag: string,
): V[] {
  return names.map((name) => {
    const hit = known.find((item) => item.name === name);
    if (hit !== undefined) return hit;
    const listed = known.map((item) => item.name).join(", ");
    throw new Config.ConfigError(`argv: --${flag}: expected one of ${listed}, got "${name}"`);
  });
}

async function withDatabase<V>(cli: Cli, work: (db: Database) => Promise<V>): Promise<V> {
  const { db } = Config.parseHostEnv(cli.env);
  if (db === null) {
    const names = "BENCH_PG_ADMIN_URL and BENCH_PG_READONLY_URL";
    throw new Config.ConfigError(`env: ${names}: expected both database URLs, got neither`);
  }
  const database = await cli.openDatabase(db);
  try {
    return await work(database);
  } finally {
    await Promise.all([database.adapter.close(), database.admin.close()]);
  }
}

async function runTool(cli: Cli, argv: readonly string[], timeoutMs: number): Promise<string> {
  const result = await cli.exec({ argv, cwd: at(cli), timeoutMs });
  if (result.exitCode === 0) return result.stdout.trim();
  const detail = result.stderr.trim().slice(-MAX_PROCESS_ERROR_CHARS);
  throw new CommandError(`${argv.join(" ")} exited ${result.exitCode}: ${detail}`);
}

async function prepare(command: Command<"prepare">, cli: Cli): Promise<number> {
  const options = {
    corpusDir: at(cli, command.corpusDir),
    cacheDir: at(cli, CORPUS_CACHE_DIR),
    tasksFile: at(cli, TASKS_FILE),
    tracks: command.tracks,
  };
  const download = createDownloader(cli.fetch, DOWNLOAD_TIMEOUT_MS);
  const run = createProcessRunner(cli.exec);
  const report = await withDatabase(cli, (db) => prepareCorpus(options, { ...db, download, run }));
  const { tasks, digestSha256 } = report.manifest;
  const perTrack = command.tracks.map(
    (track) => `${track} ${tasks.filter((task) => task.track === track).length}`,
  );
  cli.write(`prepared ${tasks.length} tasks (${perTrack.join(", ")}) in ${options.tasksFile}`);
  cli.write(`manifest sha256 ${digestSha256}; quarantined ${report.quarantined.length} tasks`);
  for (const note of report.notes) cli.write(`note: ${note}`);
  return EXIT_OK;
}

async function setupSandboxes(command: Command<"setup-sandboxes">, cli: Cli): Promise<number> {
  // The template always carries every agent CLI, so the flag only has its names checked.
  if (command.agents !== null) pick((await loadSettings(cli)).agents, command.agents, "agents");
  const ca = await ensureMitmCa(at(cli, GATEWAY_CACHE_DIR));
  const built = await Sbx.buildSandboxTemplate({
    run: (argv, timeoutMs) => runTool(cli, argv, timeoutMs),
    env: cli.env,
    entryFile: import.meta.path,
    binaryDir: at(cli, GATE_BINARY_DIR),
    caCertPath: ca.certPath,
  });
  if (!built.ok) throw new Config.ConfigError(built.error);
  const { binary, target } = built.value;
  cli.write(`saved template ${Sbx.SANDBOX_TEMPLATE} with gate binary ${binary} (${target})`);
  return EXIT_OK;
}

async function verifyScorer(command: Command<"verify-scorer">, cli: Cli): Promise<number> {
  const options = { corpusDir: at(cli, command.corpusDir), cacheDir: at(cli, SCORER_CACHE_DIR) };
  const { tallies, provenDatasets } = await withDatabase(cli, async (db) => {
    const loaded = await loadScorerPairs(options, db);
    for (const note of loaded.notes) cli.write(`note: ${note}`);
    const judged = await verifyScorerAgainstCorpus(loaded.pairs, db.adapter);
    return { tallies: judged, provenDatasets: loaded.provenDatasets };
  });
  let sound = true;
  for (const { dataset, refutedEquivalent, ...counts } of tallies) {
    const unsoundRefutations = refutedEquivalent.length;
    cli.write(`${dataset}: ${JSON.stringify({ unsoundRefutations, ...counts })}`);
    for (const id of refutedEquivalent) cli.write(`${dataset}: refuted equivalent pair ${id}`);
    if (provenDatasets.includes(dataset) && unsoundRefutations > 0) sound = false;
  }
  return sound ? EXIT_OK : EXIT_FAILED;
}

async function selectRun(command: Command<"run">, cli: Cli) {
  const settings = await loadSettings(cli);
  const presets = pick(settings.agents, command.agents, "agents");
  const [profile] = pick(settings.profiles, [command.augmentation], "augmentation");
  if (!(await Bun.file(at(cli, TASKS_FILE)).exists())) {
    throw new CommandError(`${TASKS_FILE} is missing; run sqlbench prepare first`);
  }
  const manifest = await readTaskManifest(at(cli, TASKS_FILE));
  if (!manifest.ok) throw new CommandError(`${manifest.error}; run sqlbench prepare again`);
  const tasks = manifest.value.tasks.filter((task) => task.profiles.includes(command.profile));
  const [firstPreset, firstTask] = [presets[0], tasks[0]];
  if (profile === undefined || firstPreset === undefined || firstTask === undefined) {
    throw new CommandError(`no task in ${TASKS_FILE} belongs to profile ${command.profile}`);
  }
  const { providerKeys } = Config.parseHostEnv(cli.env);
  const keyless = presets.find((preset) => providerKeys[preset.provider] === undefined);
  if (keyless !== undefined) {
    const variable = `${keyless.provider.toUpperCase()}_API_KEY`;
    throw new Config.ConfigError(`env: ${variable}: agent ${keyless.name} needs this key`);
  }
  const sandboxed = presets.some((preset) => preset.harness.kind !== "api-agent");
  const materialize = createAugmentationMaterializer(fsBundleReader);
  const { digestSha256: manifestSha256 } = manifest.value;
  const first = { preset: firstPreset, task: firstTask };
  return {
    settings,
    presets,
    profile,
    tasks,
    first,
    providerKeys,
    sandboxed,
    materialize,
    manifestSha256,
  };
}

type Selection = Awaited<ReturnType<typeof selectRun>>;

async function snapshotRun(
  cli: Cli,
  command: Command<"run">,
  chosen: Selection,
  live: { readonly adapter: T.DialectAdapter; readonly gatewayPort: number },
): Promise<RunConfigSnapshot> {
  const { profile, presets, first } = chosen;
  const { gatewayPort } = live;
  const startedAtIso = new Date().toISOString();
  const runId = `${startedAtIso.replace(/[:.]/g, "-")}-${command.profile}-${profile.name}`;
  if (!isRunId(runId) || !isTrialToken(DIGEST_TOKEN)) throw new Error(`bad run id ${runId}`);
  const probeName = `sqlbench-probe-${process.pid}`;
  const probeSpec = { name: probeName, template: Sbx.SANDBOX_TEMPLATE, gatewayPort };
  const versions = await probeHarnessVersions(cli.sandbox, presets, probeSpec);
  if (!versions.ok) throw new CommandError(versions.error);
  const digestRequest = { profile, preset: first.preset, token: DIGEST_TOKEN, gatewayPort };
  const { digestSha256 } = await chosen.materialize(digestRequest);
  const sbx = chosen.sandboxed
    ? await Sbx.describeSbx((argv, timeoutMs) => runTool(cli, argv, timeoutMs))
    : { sbxVersion: NOT_USED, templateDigest: NOT_USED };
  return {
    runId,
    startedAtIso,
    executionProfile: command.profile,
    accessMode: command.accessMode,
    augmentation: { profile: profile.name, digestSha256 },
    agents: presets,
    manifestSha256: chosen.manifestSha256,
    pricingSha256: chosen.settings.pricingSha256,
    ...sbx,
    harnessVersions: versions.value,
    dbSettings: await readDbSettings(live.adapter, first.task.dbId),
  };
}

async function run(command: Command<"run">, cli: Cli): Promise<number> {
  const chosen = await selectRun(command, cli);
  const { settings, presets, profile, tasks, materialize } = chosen;
  return withDatabase(cli, async ({ adapter }) => {
    const gateway = await startGatewayServer({
      clock: CLOCK,
      fetch: cli.fetch,
      dialects: () => adapter,
      providerKeys: chosen.providerKeys,
      execCaps: EXPLORATORY_EXEC_CAPS,
      upstreamBases: cli.upstreamBases,
      mitmCacheDir: chosen.sandboxed ? at(cli, GATEWAY_CACHE_DIR) : null,
    });
    try {
      const gatewayPort = gateway.port;
      const fresh = await snapshotRun(cli, command, chosen, { adapter, gatewayPort });
      const opened = await openRunDir({
        resumeDir: command.resumeDir === null ? null : at(cli, command.resumeDir),
        runsDir: at(cli, RUNS_DIR),
        tasksFile: at(cli, TASKS_FILE),
        fresh,
        readTrials: Trials.readTrialRecords,
      });
      if (!opened.ok) throw new Config.ConfigError(`argv: --resume: ${opened.error}`);
      const plan = opened.value;
      // An open database pool holds four connections for 30 s, so each schema is read through its
      // own short-lived adapter instead of piling every database's pool onto the server at once.
      const ddl = new Map<T.DbId, string>();
      for (const dbId of new Set(tasks.map((task) => task.dbId))) {
        const catalog = await withDatabase(cli, (db) => db.adapter.introspectSchema(dbId));
        ddl.set(dbId, catalog.ddl);
      }
      const jobs = tasks.flatMap((task) =>
        presets.map((preset) => ({ task, preset, profile, ddl: ddl.get(task.dbId) ?? "" })),
      );
      const trialPorts = {
        sandbox: cli.sandbox,
        materialize,
        gateway,
        harness: Trials.createAgentHarness(cli.sandbox, cli.fetch),
        clock: CLOCK,
        costOf: (usage: T.UsageByModel) => Config.computeCostUsd(usage, settings.pricing),
        append: Trials.createTrialAppender(path.join(plan.dir, RUN_FILES.trials)),
      };
      const records = await Trials.runTrials(jobs, trialPorts, {
        runId: plan.runId,
        accessMode: command.accessMode,
        gatewayPort,
        sandboxTemplate: Sbx.SANDBOX_TEMPLATE,
        trialTimeoutMs: settings.trialTimeoutMs,
        queryBudget: settings.queryBudget,
        maxConcurrency: command.concurrency,
        statsProvenance: command.allowUnproxiedOauth ? "cli_stream_unverified" : "wire_verified",
        completed: plan.completed,
        signal: cli.interrupt,
      });
      cli.write(`ran ${records.length} of ${jobs.length} trials into ${plan.dir}`);
      return EXIT_OK;
    } finally {
      await gateway.stop();
    }
  });
}

async function grade(command: Command<"grade">, cli: Cli): Promise<number> {
  const runDir = at(cli, command.runDir);
  const result = await withDatabase(cli, ({ adapter }) =>
    gradeRun(runDir, {
      adapter,
      clock: CLOCK,
      compareRunDirs: command.compareRunDirs.map((dir) => at(cli, dir)),
      readManifest: readTaskManifest,
      readTrials: Trials.readTrialRecords,
    }),
  );
  if (!result.ok) throw new CommandError(`${result.error.kind}: ${result.error.message}`);
  const { kept, graded } = result.value;
  for (const { grade, timing } of graded) {
    const { funnelMs, profileMs } = timing;
    const spent = `funnel ${funnelMs.toFixed(1)} ms, profile ${profileMs.toFixed(1)} ms`;
    cli.write(`graded ${grade.agent}@${grade.augmentation} on ${grade.taskId}: ${spent}`);
  }
  const count = kept.length + graded.length;
  cli.write(`graded ${count} trials into ${path.join(runDir, RUN_FILES.grades)}`);
  return EXIT_OK;
}

async function report(command: Command<"report">, cli: Cli): Promise<number> {
  const runDir = at(cli, command.runDir);
  const config = await readRunConfig(path.join(runDir, RUN_FILES.config));
  const trials = await Trials.readTrialRecords(path.join(runDir, RUN_FILES.trials));
  const grades = await readGradeRecords(path.join(runDir, RUN_FILES.grades));
  if (grades === null) throw new CommandError(`${runDir} has no grades; run sqlbench grade first`);
  const stats = buildReportStats(config, trials, grades);
  if (!stats.ok) throw new CommandError(`${stats.error.kind}: ${JSON.stringify(stats.error.key)}`);
  await Bun.write(path.join(runDir, "report.md"), renderMarkdown(stats.value));
  await Bun.write(path.join(runDir, "report.html"), renderHtml(stats.value));
  cli.write(`wrote report.md and report.html in ${runDir}`);
  return EXIT_OK;
}

function dispatch(command: Exclude<Config.CliCommand, Command<"help">>, cli: Cli) {
  switch (command.kind) {
    case "prepare":
      return prepare(command, cli);
    case "setup-sandboxes":
      return setupSandboxes(command, cli);
    case "verify-scorer":
      return verifyScorer(command, cli);
    case "run":
      return run(command, cli);
    case "grade":
      return grade(command, cli);
    case "report":
      return report(command, cli);
  }
}

export function hostPorts(interrupt: AbortSignal = new AbortController().signal): CliPorts {
  return {
    env: Bun.env,
    rootDir: process.cwd(),
    fetch,
    exec: Sbx.execHostTool,
    sandbox: Sbx.createSbxSandboxRunner({ spawn: Sbx.spawnWithBun }),
    upstreamBases: UPSTREAM_BASES,
    // Imported on first use: the gate binary never opens a database, and the SQL parser's WASM
    // file is absent inside a sandbox.
    openDatabase: async (db) => {
      const { createDatabaseAdmin, createDialect } = await import("./dialects/registry.ts");
      const admin = createDatabaseAdmin("postgres", db);
      return { adapter: await createDialect("postgres", db), admin };
    },
    interrupt,
  };
}

// Help and argument errors answer at once. Every other command returns a promise of its exit code.
export function runCli(
  argv: readonly string[],
  write: (line: string) => void,
  ports: CliPorts = hostPorts(),
): number | Promise<number> {
  const cli: Cli = { ...ports, write };
  const refused = (error: unknown): number => {
    if (!(error instanceof Config.ConfigError || error instanceof CommandError)) throw error;
    write(error.message);
    return error instanceof CommandError ? EXIT_FAILED : EXIT_USAGE;
  };
  if (isMember(GATE_ENDPOINTS, argv[0])) {
    return runGateClient({
      argv,
      gateUrl: cli.env["SQLBENCH_GATE_URL"],
      token: cli.env["SQLBENCH_TRIAL_TOKEN"],
      fetch: cli.fetch,
      readFile: (file) => Bun.file(file).text(),
      write: (text) => write(text.replace(/\n$/, "")),
    });
  }
  try {
    const command = Config.parseCliArgs(argv);
    if (command.kind !== "help") return dispatch(command, cli).catch(refused);
    write(USAGE);
    return EXIT_OK;
  } catch (error) {
    return refused(error);
  }
}

if (import.meta.main) {
  const interrupt = new AbortController();
  process.once("SIGINT", () => interrupt.abort());
  const write = (line: string): void => console.log(line);
  process.exitCode = await runCli(Bun.argv.slice(2), write, hostPorts(interrupt.signal));
}
