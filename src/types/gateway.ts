import type { DbId, TrialToken } from "./ids.ts";
import type { Result } from "./result.ts";
import type { DialectId } from "./dialect.ts";
import type { GateError, TrialLedger } from "./ledger.ts";

export type AccessMode = "live-db" | "schema-only";
export type ProviderId = "anthropic" | "openai" | "xai" | "gemini" | "moonshot" | "openrouter";

export type AnthropicCredential =
  | { readonly kind: "api_key"; readonly key: string }
  | { readonly kind: "subscription"; readonly token: string };

export type ProviderKeys = Readonly<
  Partial<Record<Exclude<ProviderId, "anthropic">, string>> & { anthropic?: AnthropicCredential }
>;

export type GateSqlRequest = { readonly sql: string };

export type GateResponse<T> = Result<T, GateError>;

// A null cell is SQL NULL, which a plain string cell could not tell apart from the text 'NULL'.
export interface GateQueryData {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly (string | null)[])[];
  readonly truncated: boolean;
  readonly execMs: number;
  readonly queriesRemaining: number;
}

export type GateSubmitData = { readonly sealedAtNs: string };

export interface TrialRegistration {
  readonly token: TrialToken;
  readonly dbId: DbId;
  readonly dialect: DialectId;
  readonly accessMode: AccessMode;
  readonly allowedModels: readonly string[];
  readonly queryBudget: number;
}

export type TrialExit = { readonly exitedAtNs: bigint; readonly answerFileSql: string | null };

// registerTrial starts the trial clock, so call it after staging and right before the agent runs.
export interface TrialGatewayPort {
  registerTrial(registration: TrialRegistration, onSealed: () => void): void;
  finalizeTrial(token: TrialToken, exit: TrialExit): Promise<TrialLedger>;
}
