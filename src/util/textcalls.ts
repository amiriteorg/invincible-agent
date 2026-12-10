/**
 * Tool calls a model wrote into its text instead of making them, recovered. Open models served behind an endpoint
 * whose tool-call parser doesn't match their chat template leak their native format into the text; others answer in
 * a markdown JSON block. Each call is kept only if it names one of our tools (`isTool`), so prose that merely
 * contains JSON is left alone. Formats:
 *
 * - `<tool_call>{"name": …, "arguments": …}</tool_call>` (Hermes, Qwen), with Qwen3-Coder's
 *   `<function=name><parameter=key>value</parameter></function>` or GLM's `<arg_key>`/`<arg_value>` inside;
 * - `<invoke name="…"><parameter name="…">…</parameter></invoke>`, optionally inside `<function_calls>`;
 * - Kimi's `<|tool_call_begin|>functions.name:0<|tool_call_argument_begin|>{…}<|tool_call_end|>`;
 * - DeepSeek's `<｜tool▁call▁begin｜>…<｜tool▁sep｜>…<｜tool▁call▁end｜>`;
 * - Mistral's `[TOOL_CALLS]`, Llama's `<|python_tag|>`;
 * - a fenced or bare JSON object (or array) shaped like a call;
 * - `<toolname><param>value</param></toolname>` for a tool's own name.
 */
import { parseLooseJson } from "./json-repair.ts";

export interface TextToolCall {
  name: string;
  /** An object, or the raw argument text when it couldn't be read here (the tool registry reads it again). */
  arguments: Record<string, unknown> | string;
}

export interface ExtractedCalls {
  calls: TextToolCall[];
  /** The text with the calls (and any stray tool-call tokens) taken out. */
  text: string;
  /** Which formats were found, for the record. */
  formats: string[];
}

type Extractor = (text: string, isTool: (name: string) => boolean) => { calls: TextToolCall[]; text: string } | null;

const NAME_KEYS = ["name", "tool", "tool_name", "toolName", "function", "function_name", "action", "command_name"];
const ARG_KEYS = ["arguments", "parameters", "args", "input", "params", "tool_input", "action_input", "argument"];

/** A JSON value shaped like one or more calls to our tools, read as calls; null if it isn't. */
export function callsFromJson(value: unknown, isTool: (name: string) => boolean): TextToolCall[] | null {
  if (Array.isArray(value)) {
    if (!value.length) return null;
    const all: TextToolCall[] = [];
    for (const item of value) {
      const calls = callsFromJson(item, isTool);
      if (!calls) return null;
      all.push(...calls);
    }
    return all;
  }
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (Array.isArray(obj.tool_calls)) return callsFromJson(obj.tool_calls, isTool);
  // OpenAI's shape: {"type": "function", "function": {"name": …, "arguments": …}}
  if (obj.function && typeof obj.function === "object" && !Array.isArray(obj.function)) return callsFromJson(obj.function, isTool);
  let name: string | undefined;
  let nameKey: string | undefined;
  for (const key of NAME_KEYS) {
    if (typeof obj[key] === "string" && isTool(obj[key] as string)) {
      name = obj[key] as string;
      nameKey = key;
      break;
    }
  }
  if (!name || !nameKey) return null;
  for (const key of ARG_KEYS) {
    const args = obj[key];
    if (args && typeof args === "object" && !Array.isArray(args)) return [{ name, arguments: args as Record<string, unknown> }];
    if (typeof args === "string") return [{ name, arguments: args }];
  }
  // The arguments given beside the name: {"tool": "bash", "command": "ls"}.
  const rest = Object.fromEntries(Object.entries(obj).filter(([key]) => key !== nameKey && key !== "type" && key !== "id"));
  return [{ name, arguments: rest }];
}

function readJson(text: string): unknown {
  try {
    const parsed = parseLooseJson(text);
    return parsed.endedInString ? undefined : parsed.value;
  } catch {
    return undefined;
  }
}

/** One leading and one trailing line break taken off a parameter's value (Qwen3-Coder and GLM put the value on its own lines). */
const paramValue = (raw: string): string => raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "");

/** Qwen3-Coder's `<function=name><parameter=key>value</parameter></function>`. */
function qwenXml(body: string, isTool: (name: string) => boolean): TextToolCall[] {
  const calls: TextToolCall[] = [];
  const fn = /<function=([^>\s]+)\s*>([\s\S]*?)(?:<\/function>|$)/g;
  for (let m = fn.exec(body); m; m = fn.exec(body)) {
    const name = m[1]!.trim();
    if (!isTool(name)) continue;
    const args: Record<string, unknown> = {};
    const param = /<parameter=([^>\s]+)\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|$)/g;
    for (let p = param.exec(m[2]!); p; p = param.exec(m[2]!)) args[p[1]!.trim()] = paramValue(p[2]!);
    calls.push({ name, arguments: args });
  }
  return calls;
}

/** GLM's `name` then `<arg_key>k</arg_key><arg_value>v</arg_value>` pairs. */
function glmArgs(body: string, isTool: (name: string) => boolean): TextToolCall[] {
  const head = /^\s*([\w.-]+)\s*(?=<arg_key>|$)/.exec(body);
  if (!head || !isTool(head[1]!)) return [];
  const args: Record<string, unknown> = {};
  const pair = /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)(?:<\/arg_value>|$)/g;
  for (let p = pair.exec(body); p; p = pair.exec(body)) {
    const raw = paramValue(p[2]!);
    // GLM writes non-string values as JSON.
    const json = /^\s*[[{]/.test(raw) ? readJson(raw) : undefined;
    args[p[1]!.trim()] = json !== undefined ? json : raw;
  }
  return [{ name: head[1]!, arguments: args }];
}

const toolCallTags: Extractor = (text, isTool) => {
  const re = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  const calls: TextToolCall[] = [];
  let found = false;
  const rest = text.replace(re, (whole, body: string) => {
    const inner = body.trim();
    let got: TextToolCall[] | null = null;
    if (/^[[{]/.test(inner)) got = callsFromJson(readJson(inner), isTool);
    else if (inner.includes("<function=")) got = qwenXml(inner, isTool);
    else if (inner.includes("<arg_key>") || /^[\w.-]+\s*$/.test(inner)) got = glmArgs(inner, isTool);
    if (!got?.length) return whole;
    found = true;
    calls.push(...got);
    return "";
  });
  return found ? { calls, text: rest } : null;
};

const qwenBare: Extractor = (text, isTool) => {
  if (!text.includes("<function=")) return null;
  const calls = qwenXml(text, isTool);
  if (!calls.length) return null;
  return { calls, text: text.replace(/<function=[^>\s]+\s*>[\s\S]*?(?:<\/function>|$)/g, "") };
};

const invokeXml: Extractor = (text, isTool) => {
  const re = /<(?:[\w-]+:)?invoke\s+name=["']([^"']+)["']\s*>([\s\S]*?)(?:<\/(?:[\w-]+:)?invoke>|$)/g;
  const calls: TextToolCall[] = [];
  let found = false;
  const rest = text.replace(re, (whole, name: string, body: string) => {
    if (!isTool(name)) return whole;
    const args: Record<string, unknown> = {};
    const param = /<(?:[\w-]+:)?parameter\s+name=["']([^"']+)["']\s*>([\s\S]*?)(?:<\/(?:[\w-]+:)?parameter>|$)/g;
    for (let p = param.exec(body); p; p = param.exec(body)) args[p[1]!] = paramValue(p[2]!);
    calls.push({ name, arguments: args });
    found = true;
    return "";
  });
  return found ? { calls, text: rest.replace(/<\/?(?:[\w-]+:)?function_calls>/g, "") } : null;
};

const kimiTokens: Extractor = (text, isTool) => {
  const re = /<\|tool_call_begin\|>\s*([\s\S]*?)\s*<\|tool_call_argument_begin\|>([\s\S]*?)(?:<\|tool_call_end\|>|$)/g;
  const calls: TextToolCall[] = [];
  const rest = text.replace(re, (whole, id: string, args: string) => {
    const name = id
      .replace(/^functions\./, "")
      .replace(/:\d+$/, "")
      .trim();
    if (!isTool(name)) return whole;
    calls.push({ name, arguments: args.trim() });
    return "";
  });
  return calls.length ? { calls, text: rest } : null;
};

const deepseekTokens: Extractor = (text, isTool) => {
  const re = /<｜tool▁call▁begin｜>([\s\S]*?)<｜tool▁sep｜>([\s\S]*?)(?:<｜tool▁call▁end｜>|$)/g;
  const calls: TextToolCall[] = [];
  const rest = text.replace(re, (whole, first: string, second: string) => {
    // V3: "function<｜tool▁sep｜>name\n```json\n{…}\n```"; V3.1 and later: "name<｜tool▁sep｜>{…}".
    let name = first.trim();
    let args = second.trim();
    if (name === "function") {
      const m = /^([\w.-]+)\s*\n([\s\S]*)$/.exec(args);
      if (!m) return whole;
      name = m[1]!;
      args = m[2]!.trim();
    }
    const fenced = /^```\w*\s*\n?([\s\S]*?)\n?```$/.exec(args);
    if (fenced) args = fenced[1]!.trim();
    if (!isTool(name)) return whole;
    calls.push({ name, arguments: args });
    return "";
  });
  return calls.length ? { calls, text: rest } : null;
};

const mistralTokens: Extractor = (text, isTool) => {
  const at = text.indexOf("[TOOL_CALLS]");
  if (at === -1) return null;
  const after = text.slice(at + "[TOOL_CALLS]".length).trim();
  // [TOOL_CALLS]name[ARGS]{…}
  const named = /^([\w.-]+)\[ARGS\]([\s\S]*)$/.exec(after);
  if (named) {
    if (!isTool(named[1]!)) return null;
    return { calls: [{ name: named[1]!, arguments: named[2]!.trim() }], text: text.slice(0, at) };
  }
  const calls = callsFromJson(readJson(after), isTool);
  return calls?.length ? { calls, text: text.slice(0, at) } : null;
};

const pythonTag: Extractor = (text, isTool) => {
  const at = text.indexOf("<|python_tag|>");
  if (at === -1) return null;
  const calls = callsFromJson(readJson(text.slice(at + "<|python_tag|>".length).replace(/<\|eom_id\|>|<\|eot_id\|>/g, "")), isTool);
  return calls?.length ? { calls, text: text.slice(0, at) } : null;
};

const fencedJson: Extractor = (text, isTool) => {
  const re = /```[ \t]*(json5?|jsonc|tool_call|tool_code|tool|function|javascript|js)?[ \t]*\n([\s\S]*?)\n?```/g;
  const calls: TextToolCall[] = [];
  const rest = text.replace(re, (whole, _lang: string | undefined, body: string) => {
    const inner = body.trim();
    if (!/^[[{]/.test(inner)) return whole;
    const got = callsFromJson(readJson(inner), isTool);
    if (!got?.length) return whole;
    calls.push(...got);
    return "";
  });
  return calls.length ? { calls, text: rest } : null;
};

const bareJson: Extractor = (text, isTool) => {
  const inner = text.trim();
  if (!/^[[{]/.test(inner) || !/[}\]]$/.test(inner)) return null;
  const calls = callsFromJson(readJson(inner), isTool);
  return calls?.length ? { calls, text: "" } : null;
};

const toolTags: Extractor = (text, isTool) => {
  const re = /<([a-z_][\w-]*)>\s*((?:<([a-z_][\w-]*)>[\s\S]*?<\/\3>\s*)+)<\/\1>/gi;
  const calls: TextToolCall[] = [];
  const rest = text.replace(re, (whole, name: string, body: string) => {
    if (!isTool(name)) return whole;
    const args: Record<string, unknown> = {};
    const param = /<([a-z_][\w-]*)>([\s\S]*?)<\/\1>/gi;
    for (let p = param.exec(body); p; p = param.exec(body)) args[p[1]!] = paramValue(p[2]!);
    calls.push({ name, arguments: args });
    return "";
  });
  return calls.length ? { calls, text: rest } : null;
};

const EXTRACTORS: [string, Extractor][] = [
  ["<tool_call> tags", toolCallTags],
  ["<function=…> XML", qwenBare],
  ["<invoke> XML", invokeXml],
  ["Kimi tool-call tokens", kimiTokens],
  ["DeepSeek tool-call tokens", deepseekTokens],
  ["[TOOL_CALLS]", mistralTokens],
  ["<|python_tag|>", pythonTag],
  ["a JSON code block", fencedJson],
  ["bare JSON", bareJson],
  ["<tool> XML tags", toolTags],
];

/** Stray tool-call section tokens left behind once the calls are out. */
const STRAY =
  /<\|tool_calls_section_begin\|>|<\|tool_calls_section_end\|>|<｜tool▁calls▁begin｜>|<｜tool▁calls▁end｜>|<\/?tool_call>|<\/?(?:[\w-]+:)?function_calls>/g;

export function extractTextToolCalls(text: string, isTool: (name: string) => boolean): ExtractedCalls {
  const calls: TextToolCall[] = [];
  const formats: string[] = [];
  let rest = text;
  for (const [format, extract] of EXTRACTORS) {
    // Once calls are found in one of the special formats, JSON in prose (a code block, say) is prose.
    if (calls.length && (format === "a JSON code block" || format === "bare JSON")) break;
    const got = extract(rest, isTool);
    if (!got) continue;
    calls.push(...got.calls);
    rest = got.text;
    formats.push(format);
  }
  if (calls.length) rest = rest.replace(STRAY, "");
  return { calls, text: calls.length ? rest.replace(/\n{3,}/g, "\n\n").trim() : text, formats };
}
