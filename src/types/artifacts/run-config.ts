import type { AgentPreset, HarnessSpec } from "../harness.ts";
import type { RunConfigSnapshot } from "../run.ts";
import { isRunId } from "../ids.ts";
import type { Result } from "../result.ts";
import {
  child,
  type Choices,
  decoded,
  fail,
  list,
  type Node,
  node,
  nullable,
  num,
  oneOf,
  parseJson,
  str,
  text,
} from "../json.ts";
import {
  ACCESS_MODES,
  ANTHROPIC_CREDENTIAL_KINDS,
  API_STYLES,
  CLI_HARNESS_IDS,
  EXECUTION_PROFILES,
  PROVIDER_IDS,
} from "../members.ts";

const HARNESS_KINDS: Choices<HarnessSpec["kind"]> = { cli: true, "api-agent": true, cmd: true };

function stringMap(n: Node): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.keys(n.value).map((key) => [key, str(n, key)]));
}

function harnessSpec(n: Node): HarnessSpec {
  const kind = oneOf(n, "kind", HARNESS_KINDS);
  switch (kind) {
    case "cli":
      return { kind, id: oneOf(n, "id", CLI_HARNESS_IDS) };
    case "api-agent":
      return { kind, apiStyle: oneOf(n, "apiStyle", API_STYLES), maxTurns: num(n, "maxTurns") };
    case "cmd":
      return {
        kind,
        binary: str(n, "binary"),
        argsTemplate: list(n, "argsTemplate", text),
        rawEnv: stringMap(child(n, "rawEnv")),
        skillDir: nullable(n, "skillDir", str),
        mcpConfigTemplate: nullable(n, "mcpConfigTemplate", str),
      };
  }
}

function agentPreset(value: unknown, where: string): AgentPreset {
  const n = node(value, where);
  return {
    name: str(n, "name"),
    provider: oneOf(n, "provider", PROVIDER_IDS),
    model: str(n, "model"),
    allowedModels: list(n, "allowedModels", text),
    harness: harnessSpec(child(n, "harness")),
  };
}

function runConfig(n: Node): RunConfigSnapshot {
  const runId = str(n, "runId");
  if (!isRunId(runId)) return fail(`${n.where}.runId`, "expected a run id");
  const augmentation = child(n, "augmentation");
  return {
    runId,
    startedAtIso: str(n, "startedAtIso"),
    executionProfile: oneOf(n, "executionProfile", EXECUTION_PROFILES),
    accessMode: oneOf(n, "accessMode", ACCESS_MODES),
    augmentation: {
      profile: str(augmentation, "profile"),
      digestSha256: str(augmentation, "digestSha256"),
    },
    agents: list(n, "agents", agentPreset),
    manifestSha256: str(n, "manifestSha256"),
    pricingSha256: str(n, "pricingSha256"),
    sbxVersion: str(n, "sbxVersion"),
    templateDigest: str(n, "templateDigest"),
    harnessVersions: stringMap(child(n, "harnessVersions")),
    dbSettings: stringMap(child(n, "dbSettings")),
    anthropicCredential: nullable(n, "anthropicCredential", (m, key) =>
      oneOf(m, key, ANTHROPIC_CREDENTIAL_KINDS),
    ),
  };
}

export const decodeRunConfig = (source: string, where: string): Result<RunConfigSnapshot, string> =>
  decoded(() => runConfig(parseJson(source, where)));
