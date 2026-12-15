import type { TrialToken } from "./ids.ts";
import type { AccessMode, ProviderId } from "./gateway.ts";
import type { SandboxHandle, StagedFile } from "./sandbox.ts";
import type { HarnessExitInfo } from "./trial.ts";

export type CliHarnessId =
  "claude-code" | "codex" | "gemini-cli" | "grok-cli" | "pi" | "agy" | "hermes";

export type HarnessId = CliHarnessId | "api-agent" | `cmd:${string}`;

export type McpServerSpec =
  | { readonly transport: "http"; readonly url: string }
  | {
      readonly transport: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
    };

export interface AugmentationProfile {
  readonly name: string;
  readonly description: string;
  readonly skills: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerSpec>>;
  readonly instructionsFile: string | null;
  readonly plugins: Readonly<Partial<Record<HarnessId, readonly string[]>>>;
  readonly extraBinaries: readonly string[];
  // A folder of <dbId>.toml files. Each trial gets its own database's file.
  readonly sqlwsSchemas: string | null;
}

export interface AugmentationRequest {
  readonly profile: AugmentationProfile;
  readonly preset: AgentPreset;
  readonly token: TrialToken;
  readonly gatewayPort: number;
}

// files, extraArgs and extraEnv serve CLI harnesses inside the sandbox. skillDirs, mcpServers
// and instructions serve the in-process api-agent, with placeholders already resolved.
export interface MaterializedAugmentation {
  readonly profile: string;
  readonly digestSha256: string;
  readonly files: readonly StagedFile[];
  readonly extraArgs: readonly string[];
  readonly extraEnv: Readonly<Record<string, string>>;
  readonly skillDirs: readonly string[];
  readonly mcpServers: Readonly<Record<string, McpServerSpec>>;
  readonly instructions: string | null;
}

export type AugmentationMaterializer = (
  request: AugmentationRequest,
) => Promise<MaterializedAugmentation>;

export type ApiStyle = "openai-chat" | "openai-responses" | "anthropic-messages" | "gemini";

export type HarnessSpec =
  | { readonly kind: "cli"; readonly id: CliHarnessId }
  | { readonly kind: "api-agent"; readonly apiStyle: ApiStyle; readonly maxTurns: number }
  | {
      readonly kind: "cmd";
      readonly binary: string;
      readonly argsTemplate: readonly string[];
      readonly rawEnv: Readonly<Record<string, string>>;
      readonly skillDir: string | null;
      readonly mcpConfigTemplate: string | null;
    };

export interface AgentPreset {
  readonly name: string;
  readonly provider: ProviderId;
  readonly model: string;
  readonly allowedModels: readonly string[];
  readonly harness: HarnessSpec;
}

export interface TrialContext {
  readonly token: TrialToken;
  readonly preset: AgentPreset;
  readonly prompt: string;
  readonly accessMode: AccessMode;
  readonly augmentation: MaterializedAugmentation;
  readonly sandbox: SandboxHandle;
  readonly gatewayPort: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export type AgentHarness = { runTrial(ctx: TrialContext): Promise<HarnessExitInfo> };
