import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { StagedFile } from "../types/sandbox.ts";
import type {
  AugmentationMaterializer,
  AugmentationProfile,
  AugmentationRequest,
  CliHarnessId,
  HarnessId,
  HarnessSpec,
  MaterializedAugmentation,
  McpServerSpec,
} from "../types/harness.ts";

type StringMap = Readonly<Record<string, string>>;

const CLEAN_HOME = "/tmp/clean";
// sandbox-kit/Dockerfile puts BIN_DIR on PATH, so staged extra binaries need no PATH override.
const BIN_DIR = `${CLEAN_HOME}/bin`;
const CLAUDE_DIR = `${CLEAN_HOME}/.claude`;
const CODEX_DIR = `${CLEAN_HOME}/.codex`;
const GEMINI_DIR = `${CLEAN_HOME}/.gemini`;
const AGY_DIR = `${GEMINI_DIR}/config`;
const GROK_DIR = `${CLEAN_HOME}/.grok`;
const PI_DIR = `${CLEAN_HOME}/.pi`;
const HERMES_DIR = `${CLEAN_HOME}/.hermes`;
const PORT_PLACEHOLDER = "${GATEWAY_PORT}";
const TOKEN_PLACEHOLDER = "${TRIAL_TOKEN}";

export interface BundleReader {
  // Paths of the regular files under hostPath, relative to it; [""] when hostPath is a file.
  listFiles(hostPath: string): Promise<readonly string[]>;
  readFile(hostPath: string): Promise<Uint8Array>;
}

type EntryRole = "skill" | "instructions" | "binary" | "sqlws_schemas" | `plugin:${string}`;
type BundleFile = {
  readonly relPath: string;
  readonly hostPath: string;
  readonly bytes: Uint8Array;
};
type ServerEntry = readonly [name: string, spec: McpServerSpec];

interface BundleEntry {
  readonly role: EntryRole;
  readonly name: string;
  readonly files: readonly BundleFile[];
}

interface StagedItems {
  readonly skills: readonly { readonly name: string; readonly guestDir: string }[];
  readonly plugins: readonly string[];
  readonly servers: readonly ServerEntry[];
  readonly instructions: string | null;
}

type InstructionsChannel =
  { readonly kind: "file"; readonly path: string } | { readonly kind: "args" | "none" };

interface McpConfigFile {
  readonly path: string;
  readonly render: (items: StagedItems) => string;
}

interface CliLayout {
  readonly env: StringMap;
  readonly skillsDir: string | null;
  readonly pluginsDir: string | null;
  readonly instructions: InstructionsChannel;
  readonly mcpConfig: McpConfigFile | null;
  readonly args: (items: StagedItems) => readonly string[];
}

type JsonStyle = { readonly httpUrlKey: "url" | "httpUrl" | "serverUrl"; readonly typed: boolean };
type AgentPlan = Omit<MaterializedAugmentation, "profile" | "digestSha256">;

const PLAIN: JsonStyle = { httpUrlKey: "url", typed: false };
const NOT_API_AGENT = { skillDirs: [], mcpServers: {}, instructions: null } as const;

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : Number(a > b));
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
const tomlKey = (key: string): string => (/^[\w-]+$/.test(key) ? key : JSON.stringify(key));

function sortedEntries<V>(record: Readonly<Record<string, V>>): (readonly [string, V])[] {
  return Object.entries(record).sort(([a], [b]) => byCodeUnit(a, b));
}

function jsonServers(servers: readonly ServerEntry[], style: JsonStyle): Record<string, unknown> {
  const render = (spec: McpServerSpec): Record<string, unknown> => {
    if (spec.transport === "http") {
      return style.typed ? { type: "http", url: spec.url } : { [style.httpUrlKey]: spec.url };
    }
    const typed = style.typed ? { type: "stdio" } : {};
    return { ...typed, command: spec.command, args: spec.args, env: spec.env };
  };
  return Object.fromEntries(servers.map(([name, spec]) => [name, render(spec)]));
}

function tomlServers(servers: readonly ServerEntry[]): string {
  if (servers.length === 0) return "[mcp_servers]\n";
  const table = ([name, spec]: ServerEntry): string => {
    const head = `[mcp_servers.${tomlKey(name)}]\n`;
    if (spec.transport === "http") return `${head}url = ${JSON.stringify(spec.url)}\n`;
    const args = spec.args.map((arg) => JSON.stringify(arg)).join(", ");
    const env = sortedEntries(spec.env).map(
      ([key, value]) => ` ${tomlKey(key)} = ${JSON.stringify(value)}`,
    );
    return `${head}command = ${JSON.stringify(spec.command)}\nargs = [${args}]\nenv = {${env.join(",")} }\n`;
  };
  return servers.map(table).join("\n");
}

const jsonMcpFile = (filePath: string, style: JsonStyle, key = "mcpServers"): McpConfigFile => ({
  path: filePath,
  render: (items) => json({ [key]: jsonServers(items.servers, style) }),
});

const CLAUDE_MCP = `${CLAUDE_DIR}/mcp.json`;

const CLI_LAYOUTS: Readonly<Record<CliHarnessId, CliLayout>> = {
  "claude-code": {
    env: { HOME: CLEAN_HOME, CLAUDE_CONFIG_DIR: CLAUDE_DIR },
    skillsDir: `${CLAUDE_DIR}/skills`,
    pluginsDir: `${CLAUDE_DIR}/plugins`,
    instructions: { kind: "file", path: `${CLAUDE_DIR}/CLAUDE.md` },
    mcpConfig: jsonMcpFile(CLAUDE_MCP, { httpUrlKey: "url", typed: true }),
    // --bare skips CLAUDE.md, skill, and plugin discovery, so a profile that stages those drops it.
    args: (items) => [
      ...(items.skills.length + items.plugins.length === 0 && items.instructions === null
        ? ["--bare"]
        : []),
      "--strict-mcp-config",
      "--mcp-config",
      CLAUDE_MCP,
      ...items.plugins.flatMap((dir) => ["--plugin-dir", dir]),
    ],
  },
  codex: {
    env: { HOME: CLEAN_HOME, CODEX_HOME: CODEX_DIR },
    skillsDir: `${CODEX_DIR}/skills`,
    pluginsDir: null,
    instructions: { kind: "file", path: `${CODEX_DIR}/AGENTS.md` },
    mcpConfig: { path: `${CODEX_DIR}/config.toml`, render: (items) => tomlServers(items.servers) },
    args: () => [],
  },
  "gemini-cli": {
    env: { HOME: CLEAN_HOME, GEMINI_CLI_HOME: CLEAN_HOME },
    skillsDir: `${GEMINI_DIR}/skills`,
    pluginsDir: `${GEMINI_DIR}/extensions`,
    instructions: { kind: "file", path: `${GEMINI_DIR}/GEMINI.md` },
    mcpConfig: {
      path: `${GEMINI_DIR}/settings.json`,
      render: (items) =>
        json({
          mcpServers: jsonServers(items.servers, { httpUrlKey: "httpUrl", typed: false }),
          contextFileName: items.instructions === null ? [] : ["GEMINI.md"],
        }),
    },
    args: () => [],
  },
  // grok 2.0.15 has no --no-auto-update flag; [cli] auto_update in config.toml turns it off.
  "grok-cli": {
    env: { HOME: CLEAN_HOME, GROK_HOME: GROK_DIR },
    skillsDir: `${GROK_DIR}/skills`,
    pluginsDir: null,
    instructions: { kind: "args" },
    mcpConfig: {
      path: `${GROK_DIR}/config.toml`,
      render: (items) => `[cli]\nauto_update = false\n\n${tomlServers(items.servers)}`,
    },
    args: (items) => [
      "--no-memory",
      ...(items.instructions === null ? [] : ["--rules", items.instructions]),
    ],
  },
  // pi still loads explicit --skill and -e paths under --no-skills and --no-extensions.
  pi: {
    env: { HOME: CLEAN_HOME, PI_CODING_AGENT_DIR: PI_DIR },
    skillsDir: `${PI_DIR}/skills`,
    pluginsDir: `${PI_DIR}/extensions`,
    instructions: { kind: "args" },
    mcpConfig: jsonMcpFile(`${PI_DIR}/mcp.json`, PLAIN),
    args: (items) => [
      "--no-session",
      "--no-extensions",
      "--no-skills",
      ...(items.servers.length === 0 ? ["--no-mcp"] : []),
      "--no-prompt-templates",
      "--no-context-files",
      ...items.skills.flatMap((skill) => ["--skill", skill.guestDir]),
      ...items.plugins.flatMap((file) => ["-e", file]),
      ...(items.instructions === null ? [] : ["--append-system-prompt", items.instructions]),
    ],
  },
  // agy rejects --settings keys it does not know, mcpServers included, so MCP goes in its own file.
  agy: {
    env: { HOME: CLEAN_HOME },
    skillsDir: `${AGY_DIR}/skills`,
    pluginsDir: null,
    instructions: { kind: "file", path: `${GEMINI_DIR}/GEMINI.md` },
    mcpConfig: jsonMcpFile(`${AGY_DIR}/mcp_config.json`, { httpUrlKey: "serverUrl", typed: false }),
    args: () => ["--disable-slash-commands"],
  },
  // --ignore-rules also drops preloaded skills, and --ignore-user-config drops config.yaml MCP.
  hermes: {
    env: { HOME: CLEAN_HOME, HERMES_HOME: HERMES_DIR },
    skillsDir: `${HERMES_DIR}/skills`,
    pluginsDir: null,
    instructions: { kind: "file", path: "/workspace/AGENTS.md" },
    mcpConfig: jsonMcpFile(`${HERMES_DIR}/config.yaml`, PLAIN, "mcp_servers"),
    args: (items) => [
      ...(items.servers.length === 0 ? ["--ignore-user-config"] : []),
      ...(items.skills.length === 0 && items.instructions === null ? ["--ignore-rules"] : []),
      ...(items.skills.length === 0 ? [] : ["--skills", items.skills.map((s) => s.name).join(",")]),
    ],
  },
};

function cmdLayout(spec: Extract<HarnessSpec, { readonly kind: "cmd" }>): CliLayout {
  const inHome = (relative: string): string => path.posix.resolve(CLEAN_HOME, relative);
  return {
    env: { HOME: CLEAN_HOME },
    skillsDir: spec.skillDir === null ? null : inHome(spec.skillDir),
    pluginsDir: null,
    instructions: { kind: "none" },
    mcpConfig:
      spec.mcpConfigTemplate === null ? null : jsonMcpFile(inHome(spec.mcpConfigTemplate), PLAIN),
    args: () => [],
  };
}

async function loadEntry(
  reader: BundleReader,
  role: EntryRole,
  root: string,
): Promise<BundleEntry> {
  const relPaths = [...(await reader.listFiles(root))].sort(byCodeUnit);
  const files = await Promise.all(
    relPaths.map(async (relPath) => {
      const hostPath = relPath === "" ? root : path.join(root, relPath);
      return { relPath, hostPath, bytes: await reader.readFile(hostPath) };
    }),
  );
  return { role, name: path.basename(root), files };
}

async function loadBundle(
  profile: AugmentationProfile,
  reader: BundleReader,
): Promise<BundleEntry[]> {
  const { instructionsFile, sqlwsSchemas } = profile;
  const roots: (readonly [EntryRole, string])[] = [
    ...profile.skills.map((root) => ["skill", root] as const),
    ...(instructionsFile === null ? [] : [["instructions", instructionsFile] as const]),
    ...profile.extraBinaries.map((root) => ["binary", root] as const),
    ...(sqlwsSchemas === null ? [] : [["sqlws_schemas", sqlwsSchemas] as const]),
    ...sortedEntries(profile.plugins).flatMap(([harness, paths = []]) =>
      paths.map((root) => [`plugin:${harness}`, root] as const),
    ),
  ];
  const entries = await Promise.all(roots.map(([role, root]) => loadEntry(reader, role, root)));
  const seen = new Set<string>();
  for (const { role, name } of entries) {
    const key = `${role}/${name}`;
    if (seen.has(key))
      throw new Error(`profile ${profile.name}: two ${role} entries are named ${name}`);
    seen.add(key);
  }
  return entries.sort((a, b) => byCodeUnit(`${a.role}/${a.name}`, `${b.role}/${b.name}`));
}

// The digest names files by bundle-relative path, so it is the same on every host and for every
// preset, token, and gateway port.
function digestBundle(profile: AugmentationProfile, entries: readonly BundleEntry[]): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const servers = sortedEntries(profile.mcpServers).map(([name, spec]) => [
    name,
    spec.transport === "http" ? spec : { ...spec, env: sortedEntries(spec.env) },
  ]);
  const listing = entries.map((entry) => [entry.role, entry.name]);
  hasher.update(JSON.stringify([profile.name, profile.description, servers, listing]));
  for (const entry of entries) {
    for (const file of entry.files) {
      hasher.update(
        `\n${JSON.stringify([entry.role, entry.name, file.relPath, file.bytes.length])}\n`,
      );
      hasher.update(file.bytes);
    }
  }
  return hasher.digest("hex");
}

function resolveServers(request: AugmentationRequest): ServerEntry[] {
  const fill = (text: string): string =>
    text
      .replaceAll(PORT_PLACEHOLDER, String(request.gatewayPort))
      .replaceAll(TOKEN_PLACEHOLDER, request.token);
  return sortedEntries(request.profile.mcpServers).map(([name, spec]) => [
    name,
    spec.transport === "http"
      ? { transport: "http", url: fill(spec.url) }
      : {
          transport: "stdio",
          command: fill(spec.command),
          args: spec.args.map(fill),
          env: Object.fromEntries(
            sortedEntries(spec.env).map(([key, value]) => [key, fill(value)]),
          ),
        },
  ]);
}

function instructionsText(entries: readonly BundleEntry[]): string | null {
  const file = entries.find((entry) => entry.role === "instructions")?.files[0];
  return file === undefined ? null : new TextDecoder().decode(file.bytes);
}

function stageEntry(entry: BundleEntry, guestRoot: string): StagedFile[] {
  return entry.files.map((file) => ({
    kind: "host_path",
    guestPath: file.relPath === "" ? guestRoot : `${guestRoot}/${file.relPath}`,
    hostPath: file.hostPath,
  }));
}

function unsupported(harness: HarnessId, item: string): Error {
  return new Error(`${harness} has no channel for the ${item} this augmentation profile declares`);
}

function planCli(
  request: AugmentationRequest,
  harness: HarnessId,
  layout: CliLayout,
  entries: readonly BundleEntry[],
): AgentPlan {
  const ofRole = (role: EntryRole): BundleEntry[] => entries.filter((entry) => entry.role === role);
  const stageUnder = (dir: string | null, role: EntryRole, item: string) => {
    const found = ofRole(role);
    if (dir !== null) return found.map((entry) => ({ entry, guestRoot: `${dir}/${entry.name}` }));
    if (found.length > 0) throw unsupported(harness, item);
    return [];
  };
  const skills = stageUnder(layout.skillsDir, "skill", "skills");
  const plugins = stageUnder(layout.pluginsDir, `plugin:${harness}`, "plugins");
  const binaries = stageUnder(BIN_DIR, "binary", "extra binaries");
  const servers = resolveServers(request);
  const instructions = instructionsText(entries);
  if (servers.length > 0 && layout.mcpConfig === null) throw unsupported(harness, "MCP servers");
  if (instructions !== null && layout.instructions.kind === "none")
    throw unsupported(harness, "instructions");
  const direct = harness === "claude-code" && request.profile.sqlwsSchemas !== null;
  const items: StagedItems = {
    skills: skills.map(({ entry, guestRoot }) => ({ name: entry.name, guestDir: guestRoot })),
    plugins: plugins.map(({ guestRoot }) => guestRoot),
    servers,
    instructions: direct ? null : instructions,
  };
  const channel = layout.instructions;
  const instructionFiles =
    !direct && channel.kind === "file"
      ? ofRole("instructions").flatMap((entry) => stageEntry(entry, channel.path))
      : [];
  const mcp = layout.mcpConfig;
  const configFiles: StagedFile[] =
    mcp === null ? [] : [{ kind: "inline", guestPath: mcp.path, content: mcp.render(items) }];
  const files = [
    ...configFiles,
    ...instructionFiles,
    ...[...skills, ...plugins, ...binaries].flatMap((it) => stageEntry(it.entry, it.guestRoot)),
  ];
  const extraArgs = [...layout.args(items)];
  if (direct && instructions !== null) extraArgs.push("--append-system-prompt", instructions);
  return { files, extraArgs, extraEnv: layout.env, ...NOT_API_AGENT };
}

// api-agent runs on the host, where host.docker.internal does not resolve.
function hostReachable(spec: McpServerSpec): McpServerSpec {
  if (spec.transport === "stdio") return spec;
  const url = new URL(spec.url);
  if (url.hostname === "host.docker.internal") url.hostname = "127.0.0.1";
  return { transport: "http", url: url.toString() };
}

function planApiAgent(request: AugmentationRequest, entries: readonly BundleEntry[]): AgentPlan {
  if (entries.some((entry) => entry.role === "plugin:api-agent"))
    throw unsupported("api-agent", "plugins");
  const servers = resolveServers(request).map(
    ([name, spec]) => [name, hostReachable(spec)] as const,
  );
  return {
    files: [],
    extraArgs: [],
    extraEnv: {},
    skillDirs: request.profile.skills,
    mcpServers: Object.fromEntries(servers),
    instructions: instructionsText(entries),
  };
}

function planFor(request: AugmentationRequest, entries: readonly BundleEntry[]): AgentPlan {
  const harness = request.preset.harness;
  switch (harness.kind) {
    case "cli":
      return planCli(request, harness.id, CLI_LAYOUTS[harness.id], entries);
    case "cmd":
      return planCli(request, `cmd:${request.preset.name}`, cmdLayout(harness), entries);
    case "api-agent":
      return planApiAgent(request, entries);
  }
}

export function createAugmentationMaterializer(reader: BundleReader): AugmentationMaterializer {
  return async (request) => {
    const entries = await loadBundle(request.profile, reader);
    const digestSha256 = digestBundle(request.profile, entries);
    return { profile: request.profile.name, digestSha256, ...planFor(request, entries) };
  };
}

// A symlink in a bundle could stage any host file into the sandbox, so the reader refuses one.
export const fsBundleReader: BundleReader = {
  async listFiles(root) {
    if ((await stat(root)).isFile()) return [""];
    const realRoot = `${await realpath(root)}${path.sep}`;
    const files: string[] = [];
    // Without followSymlinks the scan lists a symlink as an entry and never descends through it.
    const scan = new Bun.Glob("**").scan({ cwd: root, dot: true, onlyFiles: false });
    for await (const entry of scan) {
      const hostPath = path.join(root, entry);
      const info = await lstat(hostPath);
      if (info.isDirectory()) continue;
      const reject = (why: string): Error => new Error(`bundle ${root}: ${entry} ${why}`);
      if (!info.isFile())
        throw reject(info.isSymbolicLink() ? "is a symlink" : "is not a regular file");
      if (!(await realpath(hostPath)).startsWith(realRoot))
        throw reject("resolves outside the bundle");
      files.push(entry);
    }
    return files;
  },
  readFile: (hostPath) => Bun.file(hostPath).bytes(),
};
