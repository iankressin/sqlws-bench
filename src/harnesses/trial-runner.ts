import { appendFile } from "node:fs/promises";
import path from "node:path";
import { isTrialToken, type RunId, type TrialToken } from "../types/ids.ts";
import type { DialectId } from "../types/dialect.ts";
import type { TaskSpec } from "../types/task.ts";
import type { Clock, FetchFn } from "../types/ports.ts";
import type { AccessMode, TrialGatewayPort } from "../types/gateway.ts";
import type {
  AgentHarness,
  AgentPreset,
  AugmentationMaterializer,
  AugmentationProfile,
  MaterializedAugmentation,
} from "../types/harness.ts";
import type { CostFn } from "../types/run.ts";
import type { SandboxHandle, SandboxRunner, StagedFile } from "../types/sandbox.ts";
import { AUDIT_RULE, bridgeMcpServers, createApiAgent } from "./api-agent.ts";
import { WORKSPACE_DIR, createCliHarness } from "./cli-presets.ts";
import { readSqlwsUse } from "./sqlws-use.ts";
import type { HarnessExitInfo, StatsProvenance, TrialKey, TrialRecord } from "../types/trial.ts";

const TASK_FILE = `${WORKSPACE_DIR}/TASK.md`;
const ANSWER_FILE = `${WORKSPACE_DIR}/answer.sql`;
const SCHEMA_FILE = `${WORKSPACE_DIR}/schema.toml`;
const TRIAL_TOKEN_BYTES = 16;
const SANDBOX_NAME_SUFFIX_CHARS = 12;
const DIALECT_NAMES: Readonly<Record<DialectId, string>> = { postgres: "PostgreSQL" };

export interface TrialJob {
  readonly task: TaskSpec;
  readonly preset: AgentPreset;
  readonly profile: AugmentationProfile;
  readonly ddl: string;
}

export interface TrialPorts {
  readonly sandbox: SandboxRunner;
  readonly materialize: AugmentationMaterializer;
  readonly gateway: TrialGatewayPort;
  readonly harness: AgentHarness;
  readonly clock: Clock;
  readonly costOf: CostFn;
  readonly append: (record: TrialRecord) => Promise<void>;
}

export interface TrialSettings {
  readonly runId: RunId;
  readonly accessMode: AccessMode;
  readonly gatewayPort: number;
  readonly sandboxTemplate: string;
  readonly trialTimeoutMs: number;
  readonly queryBudget: number;
  readonly maxConcurrency: number;
  readonly statsProvenance: StatsProvenance;
  readonly completed: readonly TrialKey[];
  readonly signal: AbortSignal;
}

export function createAgentHarness(sandbox: SandboxRunner, fetch: FetchFn): AgentHarness {
  const cli = createCliHarness(sandbox);
  const api = createApiAgent(fetch);
  return { runTrial: (ctx) => (ctx.preset.harness.kind === "api-agent" ? api : cli).runTrial(ctx) };
}

function newTrialToken(): TrialToken {
  const bytes = crypto.getRandomValues(new Uint8Array(TRIAL_TOKEN_BYTES));
  const token = `trial_${Buffer.from(bytes).toString("hex")}`;
  if (!isTrialToken(token)) throw new Error(`generated a malformed trial token ${token}`);
  return token;
}

function isOneshot(preset: AgentPreset): boolean {
  return preset.harness.kind === "api-agent" && preset.harness.maxTurns === 1;
}

function taskMarkdown(task: TaskSpec, ddl: string | null): string {
  const sections = [`# Task\n\n${task.question}`];
  if (task.evidence !== null) sections.push(`## Evidence\n\n${task.evidence}`);
  if (task.baselineSql !== null) {
    sections.push(
      "## Baseline query\n\nWrite a query that returns exactly the same result as this one " +
        `(same rows, columns and ordering) with less work:\n\n\`\`\`sql\n${task.baselineSql}\n\`\`\``,
    );
  }
  if (ddl !== null) sections.push(`## Schema\n\n\`\`\`sql\n${ddl}\n\`\`\``);
  return `${sections.join("\n\n")}\n`;
}

function cliPrompt(task: TaskSpec, settings: TrialSettings): string {
  const explore =
    settings.accessMode === "live-db"
      ? `Explore it with sqlbench query "<sql>" (read-only, at most ${settings.queryBudget} queries).`
      : `You cannot query it. sqlbench explain "<sql>" prints a query plan without running the query.`;
  return [
    `Solve the SQL task in ${TASK_FILE}. The database is ${DIALECT_NAMES[task.dialect]}.`,
    explore,
    'Submit one final SELECT with sqlbench submit "<sql>" or sqlbench submit -f <file>.',
    "Only the first valid submission counts.",
    AUDIT_RULE,
  ].join(" ");
}

// A null sandbox means the api-agent, which runs in-process on the host.
interface Trial {
  readonly token: TrialToken;
  readonly sandbox: SandboxHandle | null;
}

interface StagedTrial extends Trial {
  readonly augmentation: MaterializedAugmentation;
  readonly prompt: string;
}

// TrialContext requires a sandbox handle, which the in-process api-agent never reads.
const IN_PROCESS: SandboxHandle = { name: "in-process" };
const ABORTED: HarnessExitInfo = { outcome: { kind: "aborted" }, cliReportedUsage: null };

function schemaFiles({ task, profile }: TrialJob): readonly StagedFile[] {
  if (profile.sqlwsSchemas === null) return [];
  const hostPath = path.join(profile.sqlwsSchemas, `${task.dbId}.toml`);
  return [{ kind: "host_path", guestPath: SCHEMA_FILE, hostPath }];
}

async function stage(
  job: TrialJob,
  ports: TrialPorts,
  settings: TrialSettings,
  trial: Trial,
): Promise<StagedTrial> {
  const { task, preset, profile } = job;
  const { token, sandbox } = trial;
  const { gatewayPort } = settings;
  const augmentation = await ports.materialize({ profile, preset, token, gatewayPort });
  const withDdl = settings.accessMode === "schema-only" || isOneshot(preset);
  const taskMd = taskMarkdown(task, withDdl ? job.ddl : null);
  if (sandbox === null) {
    // Throws now, before registration, for any MCP server the api-agent would run on the host.
    bridgeMcpServers(augmentation.mcpServers);
    return { ...trial, augmentation, prompt: taskMd };
  }
  const taskFile: StagedFile = { kind: "inline", guestPath: TASK_FILE, content: taskMd };
  await ports.sandbox.copyIn(sandbox, [taskFile, ...schemaFiles(job), ...augmentation.files]);
  return { ...trial, augmentation, prompt: cliPrompt(task, settings) };
}

// Once registered, the trial is always finalized and recorded so the gateway revokes its token
// and --resume sees it; a harness or extraction fault is rethrown only afterwards.
async function runRegistered(
  job: TrialJob,
  ports: TrialPorts,
  settings: TrialSettings,
  trial: StagedTrial,
) {
  const { task, preset, profile } = job;
  const { token, sandbox, augmentation, prompt } = trial;
  const { gatewayPort, accessMode } = settings;
  const sealed = new AbortController();
  const startedAtIso = new Date().toISOString();
  const { allowedModels } = preset;
  const { dbId, dialect } = task;
  const registration = {
    token,
    dbId,
    dialect,
    accessMode,
    allowedModels,
    queryBudget: settings.queryBudget,
  };
  ports.gateway.registerTrial(registration, () => sealed.abort());
  const [ran] = await Promise.allSettled([
    ports.harness.runTrial({
      token,
      preset,
      prompt,
      accessMode,
      augmentation,
      sandbox: sandbox ?? IN_PROCESS,
      gatewayPort,
      timeoutMs: settings.trialTimeoutMs,
      signal: AbortSignal.any([settings.signal, sealed.signal]),
    }),
  ]);
  const exitedAtNs = ports.clock.nowNs();
  const [answer, sqlws] = await Promise.allSettled([
    sandbox === null ? null : ports.sandbox.extractFile(sandbox, ANSWER_FILE),
    readSqlwsUse(ports.sandbox, sandbox, profile),
  ]);
  const answerFileSql = answer.status === "fulfilled" ? answer.value : null;
  const ledger = await ports.gateway.finalizeTrial(token, { exitedAtNs, answerFileSql });
  const sqlwsUse = sqlws.status === "fulfilled" ? sqlws.value : null;
  const record: TrialRecord = {
    runId: settings.runId,
    taskId: task.id,
    agent: preset.name,
    augmentation: profile.name,
    statsProvenance: settings.statsProvenance,
    startedAtIso,
    exit: ran.status === "fulfilled" ? ran.value : ABORTED,
    ledger,
    cost: ports.costOf(ledger.usageByModel),
    ...(sqlwsUse === null ? {} : { sqlwsUse }),
  };
  await ports.append(record);
  for (const step of [ran, answer, sqlws]) if (step.status === "rejected") throw step.reason;
  return record;
}

async function runOne(job: TrialJob, ports: TrialPorts, settings: TrialSettings) {
  const token = newTrialToken();
  const sandbox =
    job.preset.harness.kind === "api-agent"
      ? null
      : await ports.sandbox.create({
          name: `sqlbench-${token.slice(-SANDBOX_NAME_SUFFIX_CHARS)}`,
          template: settings.sandboxTemplate,
          gatewayPort: settings.gatewayPort,
        });
  try {
    const staged = await stage(job, ports, settings, { token, sandbox });
    return await runRegistered(job, ports, settings, staged);
  } finally {
    if (sandbox !== null) await ports.sandbox.destroy(sandbox);
  }
}

function createLimiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <V>(task: () => Promise<V>): Promise<V> => {
    if (active < limit) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next === undefined) active -= 1;
      else next();
    }
  };
}

const resumeKey = (agent: string, augmentation: string, taskId: string): string =>
  JSON.stringify([agent, augmentation, taskId]);

export async function runTrials(
  jobs: readonly TrialJob[],
  ports: TrialPorts,
  settings: TrialSettings,
): Promise<readonly TrialRecord[]> {
  const done = new Set(settings.completed.map((k) => resumeKey(k.agent, k.augmentation, k.taskId)));
  const pending = jobs.filter(
    (job) => !done.has(resumeKey(job.preset.name, job.profile.name, job.task.id)),
  );
  const limit = createLimiter(settings.maxConcurrency);
  const settled = await Promise.allSettled(
    pending.map((job) => limit(() => runOne(job, ports, settings))),
  );
  const failures: unknown[] = [];
  const records: TrialRecord[] = [];
  for (const result of settled) {
    if (result.status === "fulfilled") records.push(result.value);
    else failures.push(result.reason);
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `${failures.length} of ${pending.length} trials failed`);
  }
  return records;
}

// One appendFile per record keeps each line a single O_APPEND write. The chain keeps this
// process's writes ordered, and a failed write rejects only its own caller.
export function createTrialAppender(file: string): (record: TrialRecord) => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  return (record) => {
    const write = tail.then(() => appendFile(file, `${JSON.stringify(record)}\n`));
    tail = write.catch(() => undefined);
    return write;
  };
}
