// A graded submission must compute its answer from the task's tables alone. These names read
// something else: the session, the catalogs, statistics, storage or the running statement.

export type UseKind = "function" | "keyword" | "type" | "column" | "relation";

const FUNCTION_PREFIXES = [
  "pg_",
  "_pg_",
  "current_",
  "inet_client_",
  "inet_server_",
  "txid_",
  "to_reg",
];
const FUNCTIONS = new Set([
  "session_user",
  "system_user",
  "getpgusername",
  "getdatabaseencoding",
  "get_current_ts_config",
  "version",
  "obj_description",
  "col_description",
  "shobj_description",
  "format_type",
  "oidvectortypes",
  "row_security_active",
  "mxid_age",
  "nextval",
  "currval",
  "lastval",
  "setval",
]);
// These clocks move within a transaction. They show the driver's cursor batches, which EXPLAIN
// lacks, and the time the harness spent before the query. now() stays fixed, so it shows neither.
const MOVING_CLOCKS = new Set(["statement_timestamp", "clock_timestamp", "timeofday"]);
const PRIVILEGE_FUNCTION = /^has_\w+_privilege$/;
// regclass and its kin look a name up in the catalogs, as a type and as its input function.
const REG_NAME = /^_?reg(class|collation|config|dictionary|namespace|oper|proc|role|type)/;
// The SQL keywords without parentheses that read the clock. The others read the session.
const CLOCK_KEYWORDS = new Set([
  "SVFOP_CURRENT_DATE",
  "SVFOP_CURRENT_TIME",
  "SVFOP_CURRENT_TIME_N",
  "SVFOP_CURRENT_TIMESTAMP",
  "SVFOP_CURRENT_TIMESTAMP_N",
  "SVFOP_LOCALTIME",
  "SVFOP_LOCALTIME_N",
  "SVFOP_LOCALTIMESTAMP",
  "SVFOP_LOCALTIMESTAMP_N",
]);
// Every table has these columns. They hold transaction ids, the table's oid and the row's page.
const SYSTEM_COLUMNS = new Set(["tableoid", "xmin", "xmax", "cmin", "cmax", "ctid"]);

const READS_ENVIRONMENT: Readonly<Record<UseKind, (name: string) => boolean>> = {
  function: (name) =>
    FUNCTIONS.has(name) ||
    MOVING_CLOCKS.has(name) ||
    PRIVILEGE_FUNCTION.test(name) ||
    REG_NAME.test(name) ||
    FUNCTION_PREFIXES.some((prefix) => name.startsWith(prefix)),
  keyword: (name) => !CLOCK_KEYWORDS.has(name),
  // A catalog row type such as pg_sequences has reg columns, which a record cast fills from text.
  type: (name) => REG_NAME.test(name) || name.startsWith("pg_"),
  column: (name) => SYSTEM_COLUMNS.has(name),
  // pg_catalog comes first on every search path, and a CTE of the same name hides only part of
  // a query, so the name alone decides.
  relation: (name) => name.startsWith("pg_"),
};

// Says what a name reads besides the rows of the task's tables, or null when it reads nothing.
// The parser already folds an unquoted name to lower case, and no quoted one names a built-in.
export function environmentRead(kind: UseKind, name: string): string | null {
  if (!READS_ENVIRONMENT[kind](name)) return null;
  return `${kind} ${name.replace(/^SVFOP_/, "").toLowerCase()}`;
}
