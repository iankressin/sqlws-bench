import { parse, type Node, type ParseResult, type ResTarget, type SelectStmt } from "libpg-query";
import type {
  OrderByKey,
  Result,
  SqlAstInfo,
  SqlFeatureTag,
  SqlLiteral,
  SqlRejection,
} from "../../types.ts";
import { environmentRead, type UseKind } from "./environment.ts";

type AstRecord = Readonly<Record<string, unknown>>;
type LiteralContext = SqlLiteral["context"];
// clause is the context of the clause around a node, which an array hands back to its members.
interface Frame {
  readonly context: LiteralContext;
  readonly column: string | null;
  readonly clause: LiteralContext;
}
interface AstNode {
  readonly tag: string;
  readonly body: AstRecord;
  readonly frame: Frame;
}

// A prefix also covers its variants, such as pg_sleep_for, dblink_exec and query_to_xmlschema.
// ts_stat and ts_rewrite run a query given as text, which this validator never sees.
const FORBIDDEN_FUNCTION_PREFIXES = [
  "pg_sleep",
  "pg_read_",
  "pg_ls_",
  "pg_stat_file",
  "pg_file_",
  "dblink",
  "lo_",
  "query_to_xml",
  "table_to_xml",
  "cursor_to_xml",
  "schema_to_xml",
  "database_to_xml",
  "ts_stat",
  "ts_rewrite",
  "set_config",
  "pg_advisory",
  "pg_try_advisory",
  "pg_cancel_backend",
  "pg_terminate_backend",
  "pg_stat_get_activity",
  "pg_stat_get_backend_",
  "pg_stat_statements",
];
// Every trial logs in as the same role, so these would show one agent another trial's SQL.
const FORBIDDEN_RELATION_PREFIXES = ["pg_stat_activity", "pg_stat_statements"];
const WRITE_OR_LOCK_TAGS = new Set([
  "InsertStmt",
  "UpdateStmt",
  "DeleteStmt",
  "MergeStmt",
  "IntoClause",
  "LockingClause",
]);
const AGGREGATE_FUNCTIONS = new Set(["count", "sum", "avg", "min", "max"]);
const MIN_JOINS_FOR_TAG = 3;
const LOCATION_KEYS = new Set([
  "location",
  "rexpr_list_start",
  "rexpr_list_end",
  "list_start",
  "list_end",
]);

// libpg-query emits these fields as bare structs, so the walker names them for the rules below.
const UNTAGGED_FIELD_TAGS = new Map([
  ["SelectStmt.larg", "SelectStmt"],
  ["SelectStmt.rarg", "SelectStmt"],
  ["SelectStmt.intoClause", "IntoClause"],
  ["SelectStmt.withClause", "WithClause"],
  ["FuncCall.over", "WindowDef"],
]);
// A VALUES row and a FROM item that is not a table make rows from the query's own text, as a
// target list does, so a literal there is a projection too. A CASE test filters as WHERE does.
const CONTEXT_BY_FIELD = new Map<string, LiteralContext>([
  ["targetList", "projection"],
  ["valuesLists", "projection"],
  ["fromClause", "projection"],
  ["whereClause", "predicate"],
  ["havingClause", "predicate"],
  ["quals", "predicate"],
  ["agg_filter", "predicate"],
  ["CaseWhen.expr", "predicate"],
  ["limitCount", "limit"],
  ["limitOffset", "limit"],
  ["groupClause", "other"],
  ["sortClause", "other"],
  ["distinctClause", "other"],
  ["windowClause", "other"],
]);
// A function and a subscript compute on a literal, as an operator does, so it reaches no output
// cell as written. A projection literal is one that does.
const COMPUTING_TAGS = new Set(["FuncCall", "A_Indices"]);
const clauseFrame = (context: LiteralContext): Frame => {
  return { context, column: null, clause: context };
};
const ROOT_FRAME = clauseFrame("other");

export function isRecord(value: unknown): value is AstRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function stringNode(value: unknown): string | null {
  const text = field(field(value, "String"), "sval");
  return typeof text === "string" ? text : null;
}

function lastName(names: unknown): string | null {
  return isList(names) ? stringNode(names.at(-1)) : null;
}

function columnFields(value: unknown): readonly unknown[] {
  const fields = field(field(value, "ColumnRef"), "fields");
  return isList(fields) ? fields : [];
}

function columnRefName(value: unknown): string | null {
  return stringNode(columnFields(value).at(-1));
}

function collect(value: unknown, frame: Frame, out: AstNode[]): void {
  if (isList(value)) {
    for (const item of value) collect(item, frame, out);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (/^[A-Z]/.test(key) && isRecord(child)) visitNode(key, child, frame, out);
    else collect(child, frame, out);
  }
}

function visitNode(tag: string, body: AstRecord, frame: Frame, out: AstNode[]): void {
  out.push({ tag, body, frame });
  for (const [key, child] of Object.entries(body)) {
    const childFrame = frameForField(tag, key, body, frame);
    const untaggedTag = UNTAGGED_FIELD_TAGS.get(`${tag}.${key}`);
    if (untaggedTag !== undefined && isRecord(child))
      visitNode(untaggedTag, child, childFrame, out);
    else collect(child, childFrame, out);
  }
}

const computed = (frame: Frame): Frame =>
  frame.context === "projection" ? { ...frame, context: "other" } : frame;
const compared = (frame: Frame, other: unknown): Frame => {
  return { ...computed(frame), column: columnRefName(other) ?? frame.column };
};
const FRAME_BY_FIELD: Readonly<Record<string, (frame: Frame, body: AstRecord) => Frame>> = {
  "A_Expr.lexpr": (frame, body) => compared(frame, body["rexpr"]),
  "A_Expr.rexpr": (frame, body) => compared(frame, body["lexpr"]),
  "SubLink.subselect": (frame, body) => compared(frame, body["testexpr"]),
  "A_ArrayExpr.elements": (frame) => ({ ...frame, context: frame.clause }),
  // The 5 and 1 of numeric(5, 1) size a type.
  "TypeCast.typeName": computed,
};

function frameForField(tag: string, key: string, body: AstRecord, frame: Frame): Frame {
  const field = `${tag}.${key}`;
  const clause = CONTEXT_BY_FIELD.get(field) ?? CONTEXT_BY_FIELD.get(key);
  // A subquery inside a predicate yields values to test, so its rows open no projection.
  const tested = clause === "projection" && frame.clause === "predicate";
  if (clause !== undefined) return tested ? frame : clauseFrame(clause);
  const step = FRAME_BY_FIELD[field];
  if (step !== undefined) return step(frame, body);
  return COMPUTING_TAGS.has(tag) ? computed(frame) : frame;
}

function reject(reason: SqlRejection["reason"], message: string): Result<never, SqlRejection> {
  return { ok: false, error: { reason, message } };
}

async function parseSelectStatement(sql: string): Promise<Result<SelectStmt, SqlRejection>> {
  const parsed = await parse(sql).then(
    (tree): Result<ParseResult, SqlRejection> => ({ ok: true, value: tree }),
    (error: unknown) => reject("syntax", error instanceof Error ? error.message : String(error)),
  );
  if (!parsed.ok) return parsed;
  const statements = parsed.value.stmts ?? [];
  const statement = statements[0]?.stmt;
  if (statements.length !== 1 || statement === undefined || !("SelectStmt" in statement)) {
    return reject("not_single_select", "Submit exactly one SELECT or WITH ... SELECT statement.");
  }
  return { ok: true, value: statement.SelectStmt };
}

function hasPrefix(name: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => name.startsWith(prefix));
}

function rejectionFor(node: AstNode): SqlRejection | null {
  if (WRITE_OR_LOCK_TAGS.has(node.tag)) {
    return { reason: "writes_or_locks", message: `${node.tag} writes or locks rows.` };
  }
  const name = node.tag === "FuncCall" ? lastName(node.body["funcname"])?.toLowerCase() : undefined;
  if (name !== undefined && hasPrefix(name, FORBIDDEN_FUNCTION_PREFIXES)) {
    return { reason: "forbidden_function", message: `Function ${name} is not allowed.` };
  }
  const relation = node.tag === "RangeVar" ? node.body["relname"] : undefined;
  if (
    typeof relation === "string" &&
    hasPrefix(relation.toLowerCase(), FORBIDDEN_RELATION_PREFIXES)
  ) {
    return { reason: "forbidden_function", message: `Relation ${relation} is not allowed.` };
  }
  return null;
}

type NamedUse = readonly [UseKind, unknown];
const USE_BY_TAG: Readonly<Record<string, (body: AstRecord) => NamedUse>> = {
  FuncCall: (body) => ["function", lastName(body["funcname"])],
  SQLValueFunction: (body) => ["keyword", body["op"]],
  ColumnRef: (body) => ["column", lastName(body["fields"])],
  // (t).xmin reads a system column through the row.
  A_Indirection: (body) => ["column", lastName(body["indirection"])],
  RangeVar: (body) => ["relation", body["schemaname"] === undefined ? body["relname"] : null],
};

// A cast, a typed literal and a column definition all name their type in typeName.
function namedUses({ tag, body }: AstNode): NamedUse[] {
  const type: NamedUse = ["type", lastName(field(body["typeName"], "names"))];
  const use = USE_BY_TAG[tag]?.(body);
  return use === undefined ? [type] : [use, type];
}

// The exploration gate allows these reads. The grader's audit of a submission refuses them.
function environmentReads(nodes: readonly AstNode[]): string[] {
  const reads = nodes.flatMap(namedUses).flatMap(([kind, name]) => {
    const read = typeof name === "string" ? environmentRead(kind, name) : null;
    return read === null ? [] : [read];
  });
  return [...new Set(reads)].sort();
}

function referencedTables(nodes: readonly AstNode[]): string[] {
  const cteNames = new Set(
    nodes.filter((node) => node.tag === "CommonTableExpr").map((node) => node.body["ctename"]),
  );
  const tables = new Set<string>();
  for (const { tag, body } of nodes) {
    const relation = body["relname"];
    if (tag !== "RangeVar" || typeof relation !== "string") continue;
    const schema = body["schemaname"];
    if (typeof schema === "string") tables.add(`${schema}.${relation}`);
    else if (!cteNames.has(relation)) tables.add(relation);
  }
  return [...tables].sort();
}

function constLiteral(body: AstRecord): Pick<SqlLiteral, "kind" | "text"> {
  if (body["isnull"] === true) return { kind: "null", text: "NULL" };
  if (isRecord(body["ival"])) {
    // The protobuf encoding omits zero, so 0 arrives as an empty ival object.
    const value = body["ival"]["ival"];
    return { kind: "integer", text: typeof value === "number" ? String(value) : "0" };
  }
  const decimal = field(body["fval"], "fval");
  if (typeof decimal === "string") {
    return { kind: /^-?\d+$/.test(decimal) ? "integer" : "decimal", text: decimal };
  }
  if (isRecord(body["boolval"])) {
    return { kind: "boolean", text: field(body["boolval"], "boolval") === true ? "true" : "false" };
  }
  const text = field(body["sval"], "sval") ?? field(body["bsval"], "bsval");
  return { kind: "string", text: typeof text === "string" ? text : "" };
}

function literals(nodes: readonly AstNode[]): SqlLiteral[] {
  return nodes
    .filter((node) => node.tag === "A_Const")
    .map(({ body, frame: { context, column } }) => ({ ...constLiteral(body), context, column }));
}

function joinCount(nodes: readonly AstNode[]): number {
  let joins = 0;
  for (const { tag, body } of nodes) {
    if (tag === "JoinExpr") joins += 1;
    const from = body["fromClause"];
    if (tag === "SelectStmt" && isList(from)) joins += Math.max(0, from.length - 1);
  }
  return joins;
}

function isConditionalAggregate(node: AstNode): boolean {
  if (node.tag !== "FuncCall" || node.body["over"] !== undefined) return false;
  const name = lastName(node.body["funcname"]);
  if (name === null || !AGGREGATE_FUNCTIONS.has(name)) return false;
  if (node.body["agg_filter"] !== undefined) return true;
  const inner: AstNode[] = [];
  collect(node.body["args"], ROOT_FRAME, inner);
  return inner.some((child) => child.tag === "CaseExpr");
}

const hasTag = (tag: string) => (nodes: readonly AstNode[]) => nodes.some((n) => n.tag === tag);

const FEATURE_RULES: readonly (readonly [SqlFeatureTag, (nodes: readonly AstNode[]) => boolean])[] =
  [
    ["joins>=3", (nodes) => joinCount(nodes) >= MIN_JOINS_FOR_TAG],
    ["window", hasTag("WindowDef")],
    ["cte", hasTag("WithClause")],
    ["subquery", (nodes) => hasTag("SubLink")(nodes) || hasTag("RangeSubselect")(nodes)],
    [
      "set_op",
      (nodes) =>
        nodes.some(
          (n) => n.tag === "SelectStmt" && (n.body["op"] ?? "SETOP_NONE") !== "SETOP_NONE",
        ),
    ],
    ["case_agg", (nodes) => nodes.some(isConditionalAggregate)],
    [
      "ratio_div",
      (nodes) => nodes.some((n) => n.tag === "A_Expr" && lastName(n.body["name"]) === "/"),
    ],
  ];

function expressionKey(node: Node | undefined): string {
  return JSON.stringify(node, (key: string, value: unknown) =>
    LOCATION_KEYS.has(key) ? undefined : value,
  );
}

// PostgreSQL names an unaliased column after the column and a function call after the function.
function outputName(target: ResTarget): string | null {
  const call = field(field(target.val, "FuncCall"), "funcname");
  return target.name ?? columnRefName(target.val) ?? lastName(call);
}

function isStar(target: ResTarget): boolean {
  return field(columnFields(target.val).at(-1), "A_Star") !== undefined;
}

function targetIndex(node: Node | undefined, targets: readonly ResTarget[]): number {
  if (node !== undefined && "A_Const" in node && node.A_Const.ival !== undefined) {
    return (node.A_Const.ival.ival ?? 0) - 1;
  }
  const fields = columnFields(node);
  const name = columnRefName(node);
  const bare = fields.length === 1 && name !== null;
  const byName = bare ? targets.findIndex((target) => outputName(target) === name) : -1;
  if (byName >= 0) return byName;
  const key = expressionKey(node);
  const same = targets.findIndex((target) => expressionKey(target.val) === key);
  if (same >= 0 || fields.length !== 2 || name === null) return same;
  // A bare column that a qualified key also names is that column, or it would be ambiguous.
  return targets.findIndex(
    ({ val }) => columnFields(val).length === 1 && columnRefName(val) === name,
  );
}

// The column a key names when a star target expands to it: t.* covers t.name and name.
function starColumn(key: Node | undefined, targets: readonly ResTarget[]): string | null {
  const fields = columnFields(key);
  const qualifier = JSON.stringify(fields.slice(0, -1));
  const covered = targets.some(({ val }) => {
    const star = columnFields(val);
    if (field(star.at(-1), "A_Star") === undefined) return false;
    const whole = star.length === 1 || fields.length === 1;
    return whole || JSON.stringify(star.slice(0, -1)) === qualifier;
  });
  return covered ? columnRefName(key) : null;
}

type Placement = Pick<OrderByKey, "outputIndex" | "outputName">;
const named = (name: string | null): Placement =>
  name === null ? { outputIndex: null } : { outputIndex: null, outputName: name };

// A star expands to an unknown number of columns, so a key inside or after it keeps only the name
// that the result header gives its column. A position counts expanded columns, so it keeps none.
function placement(node: Node | undefined, targets: readonly ResTarget[]): Placement {
  const index = targetIndex(node, targets);
  const target = targets[index];
  if (target === undefined) return named(starColumn(node, targets));
  if (!targets.slice(0, index).some(isStar)) return { outputIndex: index };
  return named(node !== undefined && "A_Const" in node ? null : outputName(target));
}

function orderByKeys(select: SelectStmt): OrderByKey[] {
  let leftmost = select;
  while (leftmost.larg !== undefined) leftmost = leftmost.larg;
  const targets = (leftmost.targetList ?? []).flatMap((n) =>
    "ResTarget" in n ? [n.ResTarget] : [],
  );
  return (select.sortClause ?? []).flatMap((item) => {
    if (!("SortBy" in item)) return [];
    const descending = item.SortBy.sortby_dir === "SORTBY_DESC";
    const nulls = item.SortBy.sortby_nulls;
    // PostgreSQL sorts NULL as larger than every value, so it comes first only when descending.
    const nullsFirst =
      nulls === "SORTBY_NULLS_FIRST" || (nulls !== "SORTBY_NULLS_LAST" && descending);
    return [{ ...placement(item.SortBy.node, targets), descending, nullsFirst }];
  });
}

function hasLimit(select: SelectStmt): boolean {
  const count = select.limitCount;
  if (count === undefined) return false;
  return !("A_Const" in count && count.A_Const.isnull === true);
}

export async function parseAndValidateSelect(
  sql: string,
): Promise<Result<SqlAstInfo, SqlRejection>> {
  const statement = await parseSelectStatement(sql);
  if (!statement.ok) return statement;
  const nodes: AstNode[] = [];
  collect({ SelectStmt: statement.value }, ROOT_FRAME, nodes);
  for (const node of nodes) {
    const rejection = rejectionFor(node);
    if (rejection !== null) return { ok: false, error: rejection };
  }
  return {
    ok: true,
    value: {
      tables: referencedTables(nodes),
      orderByKeys: orderByKeys(statement.value),
      hasLimit: hasLimit(statement.value),
      literals: literals(nodes),
      features: FEATURE_RULES.filter(([, matches]) => matches(nodes)).map(([tag]) => tag),
      environmentReads: environmentReads(nodes),
    },
  };
}
