import type { ProviderId } from "../types/gateway.ts";
import { isJsonList, isJsonObject, type JsonObject } from "../types/json.ts";

// Maps one entry of a list to the entry to forward, or to undefined when the list must lose it.
type Keep = (entry: unknown) => unknown;

interface ToolRules {
  readonly tool: Keep;
  // Top-level fields that start a tool on the provider's side or name a second model.
  readonly hostedFields: readonly string[];
  // Fields a provider accepts only beside a tool list.
  readonly besideTools: readonly string[];
  // Conversation lists whose entries can define tools, each with the rule for one entry.
  readonly turns: Readonly<Record<string, Keep>>;
}

// Returns the list itself when keep changes nothing, so an untouched body is forwarded as it came.
function kept(list: readonly unknown[], keep: Keep): readonly unknown[] {
  const next = list.map((entry) => keep(entry)).filter((entry) => entry !== undefined);
  const same = next.length === list.length && next.every((entry, at) => entry === list[at]);
  return same ? list : next;
}

function withClientTools(holder: JsonObject, tool: Keep): JsonObject {
  const tools = holder["tools"];
  if (!isJsonList(tools)) return holder;
  const clientRun = kept(tools, tool);
  return clientRun === tools ? holder : { ...holder, tools: clientRun };
}

function ofType(...types: readonly string[]): Keep {
  const known = new Set(types);
  return (tool) => {
    const type = isJsonObject(tool) ? tool["type"] : undefined;
    return typeof type === "string" && known.has(type) ? tool : undefined;
  };
}

// Each type is a family and a release date. Tool search stays because it reads only the tools
// that the request itself lists.
const ANTHROPIC_CLIENT_TOOL =
  /^(?:bash|text_editor|memory|computer|computer_toolset|browser_toolset|tool_search_tool_[a-z0-9]+)_\d{8}$/;

function anthropicTool(tool: unknown): unknown {
  if (!isJsonObject(tool)) return undefined;
  const type = tool["type"];
  if (type === undefined || type === "custom") return tool;
  return typeof type === "string" && ANTHROPIC_CLIENT_TOOL.test(type) ? tool : undefined;
}

// A tool_addition block names a tool from the request's list or defines one by value.
function addsClientTool(added: unknown): boolean {
  if (!isJsonObject(added)) return false;
  if (added["type"] === "tool_reference") return true;
  return added["type"] === "tool_definition" && anthropicTool(added["definition"]) !== undefined;
}

function anthropicBlock(block: unknown): unknown {
  if (!isJsonObject(block) || block["type"] !== "tool_addition") return block;
  return addsClientTool(block["tool"]) ? block : undefined;
}

function anthropicMessage(message: unknown): unknown {
  if (!isJsonObject(message)) return message;
  const content = message["content"];
  if (!isJsonList(content)) return message;
  const blocks = kept(content, anthropicBlock);
  if (blocks === content) return message;
  return blocks.length === 0 ? undefined : { ...message, content: blocks };
}

const OPENAI_CLIENT_TOOL = ofType(
  "function",
  "custom",
  "local_shell",
  "apply_patch",
  "computer",
  "computer_use_preview",
  "tool_search",
);

// A shell tool runs on the client only when it says so. Its other environments are containers
// that the provider hosts.
function isLocalShell(tool: JsonObject): boolean {
  const environment = tool["environment"];
  return isJsonObject(environment) && environment["type"] === "local";
}

function openaiNamespace(group: JsonObject): unknown {
  const clientRun = withClientTools(group, openaiTool);
  const members = clientRun["tools"];
  return isJsonList(members) && members.length > 0 ? clientRun : undefined;
}

function openaiTool(tool: unknown): unknown {
  if (!isJsonObject(tool)) return undefined;
  if (tool["type"] === "namespace") return openaiNamespace(tool);
  if (tool["type"] === "shell") return isLocalShell(tool) ? tool : undefined;
  return OPENAI_CLIENT_TOOL(tool);
}

const FUNCTION_TOOL = ofType("function");

// The providers that speak OpenAI's wire. On its Responses side an additional_tools or
// tool_search_output input item defines tools mid-conversation.
const openaiWire = (tool: Keep, hostedFields: readonly string[]): ToolRules => ({
  tool,
  hostedFields,
  besideTools: ["tool_choice", "parallel_tool_calls"],
  turns: { input: (item) => (isJsonObject(item) ? withClientTools(item, tool) : item) },
});

// Gemini reads a tool field under its camelCase JSON name and under its proto name.
const GEMINI_CLIENT_FIELDS = new Set([
  "functionDeclarations",
  "function_declarations",
  "computerUse",
  "computer_use",
]);

function geminiTool(tool: unknown): unknown {
  if (!isJsonObject(tool)) return undefined;
  const clientRun = Object.entries(tool).filter(([field]) => GEMINI_CLIENT_FIELDS.has(field));
  if (clientRun.length === Object.keys(tool).length) return tool;
  return clientRun.length === 0 ? undefined : Object.fromEntries(clientRun);
}

const RULES: Readonly<Record<ProviderId, ToolRules>> = {
  anthropic: {
    tool: anthropicTool,
    hostedFields: ["mcp_servers", "container", "fallbacks"],
    besideTools: ["tool_choice"],
    turns: { messages: anthropicMessage },
  },
  openai: openaiWire(openaiTool, ["web_search_options"]),
  xai: openaiWire(FUNCTION_TOOL, ["search_parameters", "web_search_options"]),
  moonshot: openaiWire(FUNCTION_TOOL, []),
  openrouter: openaiWire(ofType("function", "custom"), ["plugins", "web_search_options"]),
  gemini: {
    tool: geminiTool,
    hostedFields: [],
    besideTools: ["toolConfig", "tool_config"],
    turns: {},
  },
};

// Returns the list to forward in place of tools, or undefined when tools needs no change.
function hostedRemoved(tools: unknown, tool: Keep): readonly unknown[] | undefined {
  // Gemini also accepts one tool object where the list belongs.
  const given = isJsonObject(tools) ? [tools] : tools;
  if (!isJsonList(given)) return undefined;
  const clientRun = kept(given, tool);
  return clientRun === given ? undefined : clientRun;
}

// The sandbox reaches only the gateway, so a tool that the provider runs would be its one way to
// the internet. A body that holds none comes back as the same object.
export function withoutHostedTools(provider: ProviderId, body: JsonObject): JsonObject {
  const rules = RULES[provider];
  const next = new Map(Object.entries(body));
  for (const field of rules.hostedFields) next.delete(field);
  for (const [field, keep] of Object.entries(rules.turns)) {
    const turns = next.get(field);
    if (isJsonList(turns)) next.set(field, kept(turns, keep));
  }
  const clientRun = hostedRemoved(body["tools"], rules.tool);
  if (clientRun !== undefined) next.set("tools", clientRun);
  if (clientRun?.length === 0) {
    for (const field of ["tools", ...rules.besideTools]) next.delete(field);
  }
  const same =
    next.size === Object.keys(body).length &&
    [...next].every(([field, value]) => value === body[field]);
  return same ? body : Object.fromEntries(next);
}
