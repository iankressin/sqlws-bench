import type { SqlFeatureTag } from "./sql-ast.ts";
import type { Difficulty, ExecutionProfile, TrackId } from "./task.ts";
import type { AccessMode, ProviderId } from "../types.ts";
import type { AnthropicCredential } from "./gateway.ts";
import type { ApiStyle, CliHarnessId } from "./harness.ts";
import type { Choices } from "./json.ts";
import type { GateEndpoint, GateError } from "./ledger.ts";

export const TRACK_IDS: Choices<TrackId> = {
  functional: true,
  dirty_schema: true,
  warehouse: true,
  optimize: true,
};
export const EXECUTION_PROFILES: Choices<ExecutionProfile> = {
  smoke: true,
  core: true,
  full: true,
};
export const DIFFICULTIES: Choices<Difficulty> = { simple: true, moderate: true, hard: true };
export const SQL_FEATURE_TAGS: Choices<SqlFeatureTag> = {
  "joins>=3": true,
  window: true,
  cte: true,
  subquery: true,
  set_op: true,
  case_agg: true,
  ratio_div: true,
  null_trap: true,
  sargability: true,
  rewrite: true,
};
export const PROVIDER_IDS: Choices<ProviderId> = {
  anthropic: true,
  openai: true,
  xai: true,
  gemini: true,
  moonshot: true,
  openrouter: true,
};
export const ANTHROPIC_CREDENTIAL_KINDS: Choices<AnthropicCredential["kind"]> = {
  api_key: true,
  subscription: true,
};
export const CLI_HARNESS_IDS: Choices<CliHarnessId> = {
  "claude-code": true,
  codex: true,
  "gemini-cli": true,
  "grok-cli": true,
  pi: true,
  agy: true,
  hermes: true,
};
export const API_STYLES: Choices<ApiStyle> = {
  "openai-chat": true,
  "openai-responses": true,
  "anthropic-messages": true,
  gemini: true,
};
export const ACCESS_MODES: Choices<AccessMode> = { "live-db": true, "schema-only": true };
export const GATE_ERROR_CODES: Choices<GateError["code"]> = {
  unknown_trial: true,
  trial_sealed: true,
  budget_exhausted: true,
  mode_forbidden: true,
  bad_request: true,
  sql_rejected: true,
  db_error: true,
  timeout: true,
  gateway_fault: true,
};
export const GATE_ENDPOINTS: Choices<GateEndpoint> = { query: true, explain: true, submit: true };
