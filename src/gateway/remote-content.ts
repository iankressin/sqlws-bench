import type { ProviderId } from "../types/gateway.ts";
import { isJsonList, isJsonObject, type JsonObject } from "../types/json.ts";

// A node is a turn or a content part. Each entry is a dotted path of fields: turns lead from the
// body to its nodes, inside from a node to more nodes, and urls from a node to a URL.
interface Wire {
  readonly turns: readonly string[];
  readonly inside: readonly string[];
  readonly urls: readonly string[];
}

// A tool result holds blocks, and so does a document that is built from content.
const ANTHROPIC: Wire = {
  turns: ["messages", "system"],
  inside: ["content", "source.content"],
  urls: ["source.url"],
};

// Chat Completions and Responses. A tool output holds parts. A URL sits in its field or in the
// field's url member, and a file's data may be a URL.
const OPENAI: Wire = {
  turns: ["messages", "input"],
  inside: ["content", "output"],
  urls: [
    "image_url",
    "image_url.url",
    "video_url",
    "video_url.url",
    "file_url",
    "file_data",
    "file.file_data",
  ],
};

// Gemini reads a field under its camelCase JSON name and under its proto name, and countTokens
// takes the whole request again under one field.
const GEMINI_REQUESTS = ["", "generateContentRequest.", "generate_content_request."];
const GEMINI_TURNS = ["contents", "systemInstruction", "system_instruction"];
const GEMINI: Wire = {
  turns: GEMINI_REQUESTS.flatMap((request) => GEMINI_TURNS.map((turn) => `${request}${turn}`)),
  inside: ["parts", "functionResponse.parts", "function_response.parts"],
  urls: ["fileData.fileUri", "fileData.file_uri", "file_data.fileUri", "file_data.file_uri"],
};

const WIRES: Readonly<Record<ProviderId, Wire>> = {
  anthropic: ANTHROPIC,
  openai: OPENAI,
  xai: OPENAI,
  moonshot: OPENAI,
  openrouter: OPENAI,
  gemini: GEMINI,
};

const NO_HOST = "no host";

function at(holder: unknown, path: string): unknown {
  let value = holder;
  for (const field of path.split(".")) {
    value = isJsonObject(value) ? value[field] : undefined;
  }
  return value;
}

function first<T>(items: Iterable<T>, find: (item: T) => string | null): string | null {
  for (const item of items) {
    const found = find(item);
    if (found !== null) return found;
  }
  return null;
}

// Returns the host that a URL field has the provider fetch from, or null when it names none. An
// object holds its URL in a member with a path of its own, and a data: URL carries its own bytes.
function remoteHost(value: unknown): string | null {
  if (value === undefined || value === null || isJsonObject(value)) return null;
  // URL.parse reads the scheme as a fetch would: past leading spaces and controls, in any case.
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (url?.protocol === "data:") return null;
  return url?.host || NO_HOST;
}

// A list and one object are walked alike, since Gemini takes one object where a list belongs.
function remoteBelow(wire: Wire, node: unknown, where: string): string | null {
  if (isJsonList(node)) {
    return first(node.entries(), ([index, entry]) =>
      remoteBelow(wire, entry, `${where}[${index}]`),
    );
  }
  if (!isJsonObject(node)) return null;
  const named = first(wire.urls, (field) => {
    const host = remoteHost(at(node, field));
    return host === null ? null : `${where}.${field} names ${host}`;
  });
  if (named !== null) return named;
  return first(wire.inside, (field) => remoteBelow(wire, at(node, field), `${where}.${field}`));
}

// The provider fetches a URL that a content block names and shows the result to the model, which
// would give a locked trial the internet. Returns the taint detail for the first one, or null.
export function remoteContent(provider: ProviderId, body: JsonObject): string | null {
  const wire = WIRES[provider];
  const found = first(wire.turns, (turn) => remoteBelow(wire, at(body, turn), turn));
  return found === null ? null : `${provider} ${found}`;
}
