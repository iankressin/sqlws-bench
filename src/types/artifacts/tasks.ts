import { isDbId, isTaskId, type TaskId } from "../ids.ts";
import type { Result } from "../result.ts";
import type { DialectId } from "../dialect.ts";
import type { TaskManifest, TaskSpec } from "../task.ts";
import {
  bool,
  child,
  choice,
  type Choices,
  fail,
  jsonLines,
  list,
  type Node,
  nullable,
  oneOf,
  str,
  text,
} from "../json.ts";
import { DIFFICULTIES, EXECUTION_PROFILES, SQL_FEATURE_TAGS, TRACK_IDS } from "../members.ts";

const DIALECTS: Choices<DialectId> = { postgres: true };
const TASK_KEYS = [
  "id",
  "track",
  "dbId",
  "dialect",
  "question",
  "evidence",
  "goldSql",
  "baselineSql",
  "difficulty",
  "featureTags",
  "efficiencyEligible",
  "profiles",
  "source",
] as const;

// The digest covers the file's exact bytes, so a run records which manifest it ran.
const digestOf = (body: string): string =>
  new Bun.CryptoHasher("sha256").update(body).digest("hex");

function encodeTask(task: TaskSpec): string {
  const { repo, path, id } = task.source;
  const ordered = TASK_KEYS.map(
    (key) => [key, key === "source" ? { repo, path, id } : task[key]] as const,
  );
  return JSON.stringify(Object.fromEntries(ordered));
}

export function encodeTaskManifest(tasks: readonly TaskSpec[]): {
  readonly body: string;
  readonly manifest: TaskManifest;
} {
  const sorted = [...tasks].sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)));
  const body = sorted.map((task) => `${encodeTask(task)}\n`).join("");
  return { body, manifest: { digestSha256: digestOf(body), tasks: sorted } };
}

function branded<B extends string>(n: Node, key: string, guard: (raw: string) => raw is B): B {
  const value = str(n, key);
  return guard(value) ? value : fail(`${n.where}.${key}`, `invalid id ${value}`);
}

function taskSpec(n: Node): TaskSpec {
  const extra = Object.keys(n.value).find((key) => !TASK_KEYS.some((known) => known === key));
  if (extra !== undefined) return fail(`${n.where}.${extra}`, "unexpected field");
  const [firstGold, ...moreGold] = list(n, "goldSql", text);
  if (firstGold === undefined) return fail(`${n.where}.goldSql`, "expected at least one SQL");
  const source = child(n, "source");
  return {
    id: branded(n, "id", isTaskId),
    track: oneOf(n, "track", TRACK_IDS),
    dbId: branded(n, "dbId", isDbId),
    dialect: oneOf(n, "dialect", DIALECTS),
    question: str(n, "question"),
    evidence: nullable(n, "evidence", str),
    goldSql: [firstGold, ...moreGold],
    baselineSql: nullable(n, "baselineSql", str),
    difficulty: oneOf(n, "difficulty", DIFFICULTIES),
    featureTags: list(n, "featureTags", (value, at) => choice(value, at, SQL_FEATURE_TAGS)),
    efficiencyEligible: bool(n, "efficiencyEligible"),
    profiles: list(n, "profiles", (value, at) => choice(value, at, EXECUTION_PROFILES)),
    source: { repo: str(source, "repo"), path: str(source, "path"), id: str(source, "id") },
  };
}

export function decodeTaskManifest(source: string, where: string): Result<TaskManifest, string> {
  const seen = new Set<TaskId>();
  const unique = (n: Node): TaskSpec => {
    const task = taskSpec(n);
    if (seen.has(task.id)) return fail(`${n.where}.id`, `duplicate task ${task.id}`);
    seen.add(task.id);
    return task;
  };
  const tasks = jsonLines(source, where, unique);
  if (!tasks.ok) return tasks;
  return { ok: true, value: { digestSha256: digestOf(source), tasks: tasks.value } };
}
