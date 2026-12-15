import os from "node:os";
import path from "node:path";
import * as Config from "../config.ts";
import { parseHostEnv } from "../config/host-env.ts";
import type { GatewayOptions } from "../gateway/server.ts";
import type * as Sbx from "../sandbox/sbx.ts";
import type { DatabaseAdmin, DialectAdapter, DialectConnectionConfig } from "../types/dialect.ts";
import type { FetchFn } from "../types/ports.ts";
import type { SandboxRunner } from "../types/sandbox.ts";

const MAX_PROCESS_ERROR_CHARS = 2_000;

type Database = { readonly adapter: DialectAdapter; readonly admin: DatabaseAdmin };

// rootDir holds the three TOML files, data/, runs/ and .cache/.
export interface CliPorts {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly rootDir: string;
  readonly fetch: FetchFn;
  readonly exec: typeof Sbx.execHostTool;
  readonly sandbox: SandboxRunner;
  readonly upstreamBases: GatewayOptions["upstreamBases"];
  readonly openDatabase: (db: DialectConnectionConfig) => Promise<Database>;
  readonly interrupt: AbortSignal;
}

export interface Cli extends CliPorts {
  readonly write: (line: string) => void;
}
export type Command<K extends Config.CliCommand["kind"]> = Extract<Config.CliCommand, { kind: K }>;

// An expected refusal: runCli prints the message and exits 1 without a stack trace.
export class CommandError extends Error {
  override readonly name = "CommandError";
}

export const at = (cli: Cli, ...parts: readonly string[]): string =>
  path.resolve(cli.rootDir, ...parts);

export async function loadSettings(cli: Cli) {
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

export function pick<V extends { readonly name: string }>(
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

export async function withDatabase<V>(cli: Cli, work: (db: Database) => Promise<V>): Promise<V> {
  const { db } = parseHostEnv(cli.env);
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

export async function runTool(
  cli: Cli,
  argv: readonly string[],
  timeoutMs: number,
): Promise<string> {
  const result = await cli.exec({ argv, cwd: at(cli), timeoutMs });
  if (result.exitCode === 0) return result.stdout.trim();
  const detail = result.stderr.trim().slice(-MAX_PROCESS_ERROR_CHARS);
  throw new CommandError(`${argv.join(" ")} exited ${result.exitCode}: ${detail}`);
}
