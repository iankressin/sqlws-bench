type Brand<T, B extends string> = T & { readonly __brand: B };

export type TaskId = Brand<string, "TaskId">;
export type DbId = Brand<string, "DbId">;
export type TrialToken = Brand<string, "TrialToken">;
export type RunId = Brand<string, "RunId">;

export const isTaskId = (raw: string): raw is TaskId =>
  /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw);

// A DbId names one database on the server, so it must be a safe unquoted SQL identifier.
export const isDbId = (raw: string): raw is DbId => /^[a-z][a-z0-9_]{0,62}$/.test(raw);

// 128 random bits. The sandbox holds this sentinel in place of every real provider key.
export const isTrialToken = (raw: string): raw is TrialToken => /^trial_[0-9a-f]{32}$/.test(raw);

export const isRunId = (raw: string): raw is RunId =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(raw);
