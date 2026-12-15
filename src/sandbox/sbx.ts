import { stat } from "node:fs/promises";
import path from "node:path";
import type { Result } from "../types/result.ts";
import type { ProviderId } from "../types/gateway.ts";
import type {
  ExecOutcome,
  SandboxCommand,
  SandboxHandle,
  SandboxRunner,
  SandboxSpec,
  StagedFile,
} from "../types/sandbox.ts";

const SBX = "sbx";
// sbx asks Docker Hub for a published kit on every create, and Docker Hub limits pulls. It caches a local one.
const SANDBOX_KIT = path.join(import.meta.dir, "../../sandbox-kit/shell");
const SBX_CREATE_TIMEOUT_MS = 300_000;
const SBX_COMMAND_TIMEOUT_MS = 60_000;
const MAX_SBX_STDERR_BYTES = 16 * 1024;
const MAX_EXTRACTED_FILE_BYTES = 1024 * 1024;
const INLINE_FILE_MODE = 0o644;
const PERMISSION_BITS = 0o777;
const ABSENT_FILE_EXIT_CODE = 3;
const DATABASE_PORTS = [5432, 54317] as const;
const SANDBOX_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,61}[A-Za-z0-9]$/;

const MAX_POLICY_CHECK_BYTES = 16 * 1024;
const UNLISTED_HOSTS = ["example.com", "api.groq.com"] as const;

export const SANDBOX_TEMPLATE = "sqlbench-agents:v1";
const COMPILE_TIMEOUT_MS = 10 * 60_000;
const BUILD_TEMPLATE_TIMEOUT_MS = 60 * 60_000;
const TEMPLATE_BUILD_ENV = ["GROK_URL", "GROK_SHA256", "AGY_URL", "AGY_SHA256", "HERMES_REF"];
const BUILD_TEMPLATE_SCRIPT = path.join(import.meta.dir, "../../sandbox-kit/build-template.sh");
// The gate binary runs in the template image, which docker builds for its server architecture.
const BUN_TARGETS: Readonly<Record<string, string>> = {
  arm64: "bun-linux-arm64",
  aarch64: "bun-linux-arm64",
  amd64: "bun-linux-x64",
  x86_64: "bun-linux-x64",
};

type ProviderHosts = { readonly api: string; readonly denied: readonly string[] };

const PROVIDER_HOSTS: Readonly<Record<ProviderId, ProviderHosts>> = {
  anthropic: { api: "api.anthropic.com", denied: ["anthropic.com", "**.anthropic.com"] },
  openai: {
    api: "api.openai.com",
    denied: ["openai.com", "**.openai.com", "chatgpt.com", "**.chatgpt.com"],
  },
  xai: { api: "api.x.ai", denied: ["x.ai", "**.x.ai"] },
  gemini: {
    api: "generativelanguage.googleapis.com",
    denied: ["generativelanguage.googleapis.com"],
  },
  moonshot: {
    api: "api.moonshot.ai",
    denied: ["moonshot.ai", "**.moonshot.ai", "moonshot.cn", "**.moonshot.cn"],
  },
  openrouter: { api: "openrouter.ai", denied: ["openrouter.ai", "**.openrouter.ai"] },
};

type NetworkVerdict = "allowed" | "denied";
type NetworkProbe = { readonly target: string; readonly expected: NetworkVerdict };

const WRITE_FILE_SCRIPT = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1" && chmod "$2" "$1"';
const READ_FILE_SCRIPT = `test -f "$1" || exit ${ABSENT_FILE_EXIT_CODE}; head -c ${MAX_EXTRACTED_FILE_BYTES + 1} -- "$1"`;

interface SpawnRequest {
  readonly argv: readonly string[];
  readonly stdin: Blob | null;
}

interface SpawnedProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  kill(): void;
}

export type SpawnFn = (request: SpawnRequest) => SpawnedProcess;

type Collected = { readonly bytes: Uint8Array; readonly overflow: boolean };
type Completed = { readonly exitCode: number; readonly stdout: Collected; readonly stderr: string };

export const spawnWithBun: SpawnFn = ({ argv, stdin }) => {
  const proc = Bun.spawn([...argv], { stdin, stdout: "pipe", stderr: "pipe" });
  return {
    stdout: proc.stdout,
    stderr: proc.stderr,
    exited: proc.exited,
    kill: () => proc.kill("SIGKILL"),
  };
};

// No PATH follows the kit, so the sandbox gets no bind mount of any host directory.
export function sbxCreateArgv(spec: SandboxSpec): readonly string[] {
  // Deny both names, so the database stays closed even if sbx did not map one onto the other.
  const databases = DATABASE_PORTS.flatMap((port) => [
    `localhost:${port}`,
    `host.docker.internal:${port}`,
  ]);
  const denied = [...Object.values(PROVIDER_HOSTS).flatMap((hosts) => hosts.denied), ...databases];
  return [
    SBX,
    "create",
    "--no-input",
    "--no-progress",
    `--name=${spec.name}`,
    `--template=${spec.template}`,
    "--pull=never",
    "--skills=off",
    "--static-mcp=none",
    ...denied.map((host) => `--deny-network=${host}`),
    SANDBOX_KIT,
  ];
}

// sbx maps host.docker.internal to localhost before it evaluates network policy rules.
const gatewayTarget = (spec: SandboxSpec): string => `localhost:${spec.gatewayPort}`;

function policyNetworkArgv(
  spec: SandboxSpec,
  verb: "allow" | "check",
  target: string,
): readonly string[] {
  return [SBX, "policy", verb, "network", "--no-input", `--sandbox=${spec.name}`, target];
}

function networkProbes(spec: SandboxSpec): readonly NetworkProbe[] {
  const deny = (target: string): NetworkProbe => ({ target, expected: "denied" });
  const publicHosts = [
    ...Object.values(PROVIDER_HOSTS).map((hosts) => hosts.api),
    ...UNLISTED_HOSTS,
  ];
  return [
    { target: gatewayTarget(spec), expected: "allowed" },
    ...publicHosts.map((host) => deny(`${host}:443`)),
    ...DATABASE_PORTS.map((port) => deny(`localhost:${port}`)),
  ];
}

// sbx prints the verdict on stdout and exits 1 on a denial; its errors go to stderr only.
function readVerdict(result: Completed): NetworkVerdict | null {
  const stdout = new TextDecoder().decode(result.stdout.bytes);
  const words = new Set(stdout.match(/\b(?:Allowed|Denied)\b/g));
  if (words.size !== 1) return null;
  if (result.exitCode === 0 && words.has("Allowed")) return "allowed";
  if (result.exitCode === 1 && words.has("Denied")) return "denied";
  return null;
}

export function sbxExecArgv(
  sandbox: SandboxHandle,
  command: Pick<SandboxCommand, "argv" | "env" | "cwd">,
): readonly string[] {
  const env = Object.entries(command.env)
    .map(([key, value]) => `--env=${key}=${value}`)
    .sort();
  const flags = ["--no-input", "--no-progress", `--workdir=${command.cwd}`, ...env];
  return [SBX, "exec", ...flags, sandbox.name, ...command.argv];
}

// sbx cp keeps the host UID on copied files, so files are written by the sandbox user instead.
function writeFileArgv(sandbox: SandboxHandle, guestPath: string, mode: number): readonly string[] {
  const script = [WRITE_FILE_SCRIPT, "sh", guestPath, mode.toString(8)];
  const flags = ["--no-input", "--no-progress", "--interactive"];
  return [SBX, "exec", ...flags, sandbox.name, "sh", "-c", ...script];
}

function readFileArgv(sandbox: SandboxHandle, guestPath: string): readonly string[] {
  const script = [READ_FILE_SCRIPT, "sh", guestPath];
  return [SBX, "exec", "--no-input", "--no-progress", sandbox.name, "sh", "-c", ...script];
}

async function collect(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Collected> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let overflow = false;
  for await (const chunk of stream) {
    const kept = chunk.subarray(0, Math.max(0, maxBytes - size));
    overflow ||= kept.length < chunk.length;
    chunks.push(kept);
    size += kept.length;
  }
  return { bytes: Buffer.concat(chunks), overflow };
}

async function pump(
  stream: ReadableStream<Uint8Array>,
  sink: (chunk: Uint8Array) => void,
): Promise<void> {
  for await (const chunk of stream) sink(chunk);
}

async function runToCompletion(
  spawn: SpawnFn,
  request: SpawnRequest,
  limits: { readonly timeoutMs: number; readonly maxStdoutBytes: number },
): Promise<Completed> {
  const proc = spawn(request);
  const done = Promise.all([
    proc.exited,
    collect(proc.stdout, limits.maxStdoutBytes),
    collect(proc.stderr, MAX_SBX_STDERR_BYTES),
  ]);
  const { promise: timedOut, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), limits.timeoutMs);
  try {
    const result = await Promise.race([done, timedOut]);
    if (result === null) {
      proc.kill();
      await done;
      throw new Error(
        `${request.argv.slice(0, 2).join(" ")} timed out after ${limits.timeoutMs} ms`,
      );
    }
    const [exitCode, stdout, stderr] = result;
    return { exitCode, stdout, stderr: new TextDecoder().decode(stderr.bytes) };
  } finally {
    clearTimeout(timer);
  }
}

function expectSuccess(result: Completed, argv: readonly string[]): void {
  if (result.exitCode === 0) return;
  const what = argv.slice(0, 2).join(" ");
  throw new Error(`${what} exited with code ${result.exitCode}: ${result.stderr.trim()}`);
}

// Local sbx has no per-sandbox default deny, so each sandbox proves the host policy denies what
// its own rules do not list before an agent can use it.
async function proveIsolation(spawn: SpawnFn, spec: SandboxSpec): Promise<void> {
  const limits = { timeoutMs: SBX_COMMAND_TIMEOUT_MS, maxStdoutBytes: MAX_POLICY_CHECK_BYTES };
  const wrong: string[] = [];
  for (const { target, expected } of networkProbes(spec)) {
    const argv = policyNetworkArgv(spec, "check", target);
    const verdict = readVerdict(await runToCompletion(spawn, { argv, stdin: null }, limits));
    if (verdict !== expected)
      wrong.push(`${target} got ${verdict ?? "no verdict"}, want ${expected}`);
  }
  if (wrong.length === 0) return;
  throw new Error(
    `sandbox ${spec.name} failed its network isolation check (${wrong.join("; ")}). ` +
      'Local sbx denies unlisted hosts only under the global deny-all policy, so run "sbx policy init deny-all" once on this host, then check that "sbx policy check network example.com:443" reports Denied.',
  );
}

async function stagedPayload(
  file: StagedFile,
): Promise<{ readonly data: Blob; readonly mode: number }> {
  switch (file.kind) {
    case "inline":
      return { data: new Blob([file.content]), mode: INLINE_FILE_MODE };
    case "host_path": {
      const info = await stat(file.hostPath);
      return { data: Bun.file(file.hostPath), mode: info.mode & PERMISSION_BITS };
    }
  }
}

async function execStreaming(
  spawn: SpawnFn,
  sandbox: SandboxHandle,
  command: SandboxCommand,
): Promise<ExecOutcome> {
  if (command.signal.aborted) return { kind: "aborted" };
  const proc = spawn({ argv: sbxExecArgv(sandbox, command), stdin: null });
  const finished = Promise.all([
    proc.exited,
    pump(proc.stdout, command.stdout),
    pump(proc.stderr, command.stderr),
  ]);
  const { promise: stopped, resolve: stop } = Promise.withResolvers<"timed_out" | "aborted">();
  const timer = setTimeout(() => stop("timed_out"), command.timeoutMs);
  const onAbort = (): void => stop("aborted");
  command.signal.addEventListener("abort", onAbort, { once: true });
  try {
    const winner = await Promise.race([finished.then(([exitCode]) => exitCode), stopped]);
    if (typeof winner === "number") return { kind: "exited", exitCode: winner };
    proc.kill();
    await finished;
    return { kind: winner };
  } finally {
    clearTimeout(timer);
    command.signal.removeEventListener("abort", onAbort);
  }
}

export function createSbxSandboxRunner(options: { readonly spawn: SpawnFn }): SandboxRunner {
  const { spawn } = options;
  const removed = new Set<string>();
  const run = async (argv: readonly string[], stdin: Blob | null = null): Promise<Completed> =>
    runToCompletion(
      spawn,
      { argv, stdin },
      { timeoutMs: SBX_COMMAND_TIMEOUT_MS, maxStdoutBytes: 0 },
    );

  const destroy = async (sandbox: SandboxHandle): Promise<void> => {
    if (removed.has(sandbox.name)) return;
    removed.add(sandbox.name);
    const argv = [SBX, "rm", "--no-input", "--force", sandbox.name];
    try {
      expectSuccess(await run(argv), argv);
    } catch (error) {
      removed.delete(sandbox.name);
      throw error;
    }
  };

  return {
    async create(spec) {
      if (!SANDBOX_NAME.test(spec.name))
        throw new Error(`invalid sandbox name ${JSON.stringify(spec.name)}`);
      const createArgv = sbxCreateArgv(spec);
      const limits = { timeoutMs: SBX_CREATE_TIMEOUT_MS, maxStdoutBytes: 0 };
      expectSuccess(
        await runToCompletion(spawn, { argv: createArgv, stdin: null }, limits),
        createArgv,
      );
      const sandbox = { name: spec.name };
      try {
        const allowArgv = policyNetworkArgv(spec, "allow", gatewayTarget(spec));
        expectSuccess(await run(allowArgv), allowArgv);
        await proveIsolation(spawn, spec);
      } catch (error) {
        await destroy(sandbox);
        throw error;
      }
      return sandbox;
    },

    async copyIn(sandbox, files) {
      for (const file of files) {
        const { data, mode } = await stagedPayload(file);
        const argv = writeFileArgv(sandbox, file.guestPath, mode);
        expectSuccess(await run(argv, data), argv);
      }
    },

    exec: (sandbox, command) => execStreaming(spawn, sandbox, command),

    async extractFile(sandbox, guestPath) {
      const argv = readFileArgv(sandbox, guestPath);
      const limits = {
        timeoutMs: SBX_COMMAND_TIMEOUT_MS,
        maxStdoutBytes: MAX_EXTRACTED_FILE_BYTES,
      };
      const result = await runToCompletion(spawn, { argv, stdin: null }, limits);
      if (result.exitCode === ABSENT_FILE_EXIT_CODE) return null;
      expectSuccess(result, argv);
      if (result.stdout.overflow) {
        throw new Error(
          `${guestPath} in ${sandbox.name} exceeds ${MAX_EXTRACTED_FILE_BYTES} bytes`,
        );
      }
      return new TextDecoder().decode(result.stdout.bytes);
    },

    destroy,
  };
}

interface HostToolSpec {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

// The child inherits this process's environment, which is how build-template.sh gets its inputs.
export async function execHostTool(spec: HostToolSpec) {
  const pipes = { stdin: "ignore", stdout: "pipe", stderr: "pipe", killSignal: "SIGKILL" } as const;
  const proc = Bun.spawn([...spec.argv], { ...pipes, cwd: spec.cwd, timeout: spec.timeoutMs });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

// Runs a host tool, returns its stdout, and throws when the tool fails.
type ToolRunner = (argv: readonly string[], timeoutMs: number) => Promise<string>;

// sbx prints a sha256 on the template's row only for some image stores, so a missing digest is
// recorded as unresolved instead of failing the run.
export async function describeSbx(
  run: ToolRunner,
): Promise<{ readonly sbxVersion: string; readonly templateDigest: string }> {
  const sbxVersion = await run([SBX, "version"], SBX_COMMAND_TIMEOUT_MS);
  const listArgv = [SBX, "template", "ls", "--digests", "--no-trunc"];
  const listing = await run(listArgv, SBX_COMMAND_TIMEOUT_MS);
  const [repository, tag] = SANDBOX_TEMPLATE.split(":");
  // A row names the template in one name:tag field or in leading repository and tag columns.
  const row = listing.split("\n").find((line) => {
    const [first, second] = line.trim().split(/\s+/);
    return first === SANDBOX_TEMPLATE || (first === repository && second === tag);
  });
  const digest = /sha256:[0-9a-f]{64}/.exec(row ?? "")?.[0];
  return { sbxVersion, templateDigest: digest ?? `unresolved (${SANDBOX_TEMPLATE})` };
}

interface TemplateBuild {
  readonly run: ToolRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly entryFile: string;
  readonly binaryDir: string;
  readonly caCertPath: string;
}

export async function buildSandboxTemplate(
  build: TemplateBuild,
): Promise<Result<{ readonly binary: string; readonly target: string }, string>> {
  const missing = TEMPLATE_BUILD_ENV.filter((name) => (build.env[name] ?? "") === "");
  if (missing.length > 0) {
    return { ok: false, error: `env: ${missing.join(", ")}: expected the template build inputs` };
  }
  const archProbe = ["docker", "version", "--format", "{{.Server.Arch}}"];
  const arch = (await build.run(archProbe, SBX_COMMAND_TIMEOUT_MS)).trim();
  const target = BUN_TARGETS[arch];
  if (target === undefined) {
    return { ok: false, error: `docker server architecture ${arch} has no bun compile target` };
  }
  const binary = path.join(build.binaryDir, `sqlbench-${target}`);
  const compile = ["build", "--compile", `--target=${target}`, build.entryFile];
  await build.run([process.execPath, ...compile, "--outfile", binary], COMPILE_TIMEOUT_MS);
  const script = [BUILD_TEMPLATE_SCRIPT, binary, build.caCertPath, SANDBOX_TEMPLATE];
  await build.run(["bash", ...script], BUILD_TEMPLATE_TIMEOUT_MS);
  return { ok: true, value: { binary, target } };
}
