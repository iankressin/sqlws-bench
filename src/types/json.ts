import type { Result } from "../types.ts";

export type JsonObject = Readonly<Record<string, unknown>>;
export type Choices<K extends string> = Readonly<Record<K, true>>;
// where is the path of value inside its file, such as grades.jsonl:3.correctness.
export interface Node {
  readonly where: string;
  readonly value: JsonObject;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isJsonList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

export function decodeJson(text: string): Result<unknown, string> {
  try {
    const value: unknown = JSON.parse(text);
    return { ok: true, value };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `invalid JSON: ${reason}` };
  }
}

export function fail(where: string, problem: string): never {
  throw new Error(`${where}: ${problem}`);
}

export function node(value: unknown, where: string): Node {
  return isJsonObject(value) ? { where, value } : fail(where, "expected an object");
}

export function parseJson(source: string, where: string): Node {
  const decoded = decodeJson(source);
  return decoded.ok ? node(decoded.value, where) : fail(where, decoded.error);
}

export const child = (n: Node, key: string): Node => node(n.value[key], `${n.where}.${key}`);

export function text(value: unknown, where: string): string {
  return typeof value === "string" ? value : fail(where, "expected a string");
}

export const str = (n: Node, key: string): string => text(n.value[key], `${n.where}.${key}`);

export function num(n: Node, key: string): number {
  const value = n.value[key];
  const finite = typeof value === "number" && Number.isFinite(value);
  return finite ? value : fail(`${n.where}.${key}`, "expected a finite number");
}

export function bool(n: Node, key: string): boolean {
  const value = n.value[key];
  return typeof value === "boolean" ? value : fail(`${n.where}.${key}`, "expected a boolean");
}

export function nullable<V>(n: Node, key: string, read: (n: Node, key: string) => V): V | null {
  return n.value[key] === null ? null : read(n, key);
}

export function items<V>(
  value: unknown,
  where: string,
  read: (item: unknown, at: string) => V,
): V[] {
  if (!isJsonList(value)) return fail(where, "expected a list");
  return value.map((item, index) => read(item, `${where}[${index}]`));
}

export function list<V>(n: Node, key: string, read: (item: unknown, at: string) => V): V[] {
  return items(n.value[key], `${n.where}.${key}`, read);
}

export function isMember<K extends string>(choices: Choices<K>, value: unknown): value is K {
  return typeof value === "string" && Object.hasOwn(choices, value);
}

export function choice<K extends string>(value: unknown, where: string, choices: Choices<K>): K {
  return isMember(choices, value)
    ? value
    : fail(where, `expected one of ${Object.keys(choices).join("|")}`);
}

export const oneOf = <K extends string>(n: Node, key: string, choices: Choices<K>): K =>
  choice(n.value[key], `${n.where}.${key}`, choices);
