export type StagedFile =
  | { readonly kind: "inline"; readonly guestPath: string; readonly content: string }
  | { readonly kind: "host_path"; readonly guestPath: string; readonly hostPath: string };

export interface SandboxSpec {
  readonly name: string;
  readonly template: string;
  readonly gatewayPort: number;
}

export type SandboxHandle = { readonly name: string };

export interface SandboxCommand {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly stdout: (chunk: Uint8Array) => void;
  readonly stderr: (chunk: Uint8Array) => void;
}

export type ExecOutcome =
  | { readonly kind: "exited"; readonly exitCode: number }
  | { readonly kind: "timed_out" | "aborted" };

export interface SandboxRunner {
  create(spec: SandboxSpec): Promise<SandboxHandle>;
  copyIn(sandbox: SandboxHandle, files: readonly StagedFile[]): Promise<void>;
  exec(sandbox: SandboxHandle, command: SandboxCommand): Promise<ExecOutcome>;
  extractFile(sandbox: SandboxHandle, guestPath: string): Promise<string | null>;
  destroy(sandbox: SandboxHandle): Promise<void>;
}
