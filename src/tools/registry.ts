/**
 * The tools as the model is offered them, and its calls made runnable. A call is repaired where what was meant is
 * plain, and every repair is counted; otherwise the model gets a precise error to correct itself with:
 *
 * - the name: case, separators, prefixes ("functions.bash", "default_api:read_file") and other agents' names for the
 *   same tool ("str_replace" is edit, "run_shell_command" is bash), and the str_replace_editor tool translated;
 * - the arguments: loose JSON (see json-repair), an object where a string was due, a string where an object was due,
 *   other names for a parameter ("file_path" for "path"), then the tool's schema with its coercions.
 */
import { LooseJsonError, parseLooseJson } from "../util/json-repair.ts";
import { summarizeSchema, validate, type JsonSchema } from "../util/schema.ts";
import type { Tool } from "./types.ts";

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface RawToolCall {
  id: string;
  name: string;
  /** As the model sent them: a JSON string, or (some endpoints) an object. */
  arguments: string | Record<string, unknown>;
}

export interface CallRepairs {
  /** The tool's name was not exactly one of ours. */
  name: boolean;
  /** The arguments were not valid JSON and were repaired. */
  json: boolean;
  /** The arguments came as an object instead of a JSON string. */
  argsObject: boolean;
  /** Argument names or values were repaired. */
  args: boolean;
  /** A text-editor call (view/create/str_replace) was translated to read, write or edit. */
  translated: boolean;
  notes: string[];
}

export type PreparedCall =
  | { ok: true; id: string; tool: Tool; args: Record<string, unknown>; repairs: CallRepairs; canonicalArgs: string }
  | {
      ok: false;
      id: string;
      name: string;
      error: string;
      kind: "unknown_tool" | "bad_json" | "truncated" | "schema";
      repairs: CallRepairs;
      canonicalArgs: string;
    };

const normKey = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Names of the text-editor tool (Anthropic's, SWE-agent's, OpenHands'), which takes a command: view, create, str_replace. */
const EDITOR_NAMES = new Set(["strreplaceeditor", "strreplacebasededittool", "texteditor", "fileeditor", "editor", "texteditortool", "editfiletool"]);

function snippet(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length} characters)` : text;
}

function translateEditor(args: Record<string, unknown>): { name: string; args: Record<string, unknown> } | { error: string } {
  const command = String(args.command ?? "").toLowerCase();
  const path = args.path ?? args.file_path;
  switch (command) {
    case "view":
      return { name: "read", args: { path, ...(args.view_range !== undefined ? { view_range: args.view_range } : {}) } };
    case "create":
      return { name: "write", args: { path, content: args.file_text ?? args.content ?? "" } };
    case "str_replace":
      return { name: "edit", args: { path, old_string: args.old_str ?? args.old_string, new_string: args.new_str ?? args.new_string ?? "" } };
    case "insert":
      return {
        error:
          "The editor's insert command isn't available here. Use edit: old_string is the line to insert after (with enough context to be unique), new_string is that line followed by the new lines.",
      };
    case "undo_edit":
      return { error: "undo_edit isn't available here: change the file back with edit." };
    default:
      return { error: `The editor tool has no command "${command}". Use read to view a file, write to create one, edit to change part of one.` };
  }
}

export class ToolRegistry {
  readonly tools: readonly Tool[];
  private readonly byKey = new Map<string, Tool>();

  constructor(tools: readonly Tool[]) {
    this.tools = tools;
    for (const tool of tools) this.byKey.set(normKey(tool.name), tool);
    for (const tool of tools) for (const alias of tool.aliases ?? []) if (!this.byKey.has(normKey(alias))) this.byKey.set(normKey(alias), tool);
  }

  specs(): ToolSpec[] {
    return this.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
  }

  get names(): string[] {
    return this.tools.map((t) => t.name);
  }

  get(name: string): Tool | undefined {
    return this.tools.find((t) => t.name === name);
  }

  /** One of our tools by a name a model gave it, and whether that name needed repair. */
  resolve(raw: string): { tool: Tool; repaired: boolean } | null {
    const exact = this.tools.find((t) => t.name === raw);
    if (exact) return { tool: exact, repaired: false };
    const cleaned = raw
      .trim()
      .replace(/^(?:functions?|tools?|default_api|api|repo_browser|container|assistant|mcp__\w+?__)[.:/]+/i, "")
      .replace(/^mcp__\w+?__/i, "")
      .replace(/[:]\d+$/, "")
      .replace(/\(\)$/, "");
    const tool = this.byKey.get(normKey(cleaned));
    return tool ? { tool, repaired: true } : null;
  }

  /** Whether a name (from text, say) is one of our tools, by any of its names. */
  readonly isTool = (name: string): boolean => this.resolve(name) !== null || EDITOR_NAMES.has(normKey(name));

  prepare(call: RawToolCall, options: { cutOff?: boolean } = {}): PreparedCall {
    const repairs: CallRepairs = { name: false, json: false, argsObject: false, args: false, translated: false, notes: [] };
    const rawText = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
    const failure = (kind: "unknown_tool" | "bad_json" | "truncated" | "schema", error: string, canonical?: unknown): PreparedCall => ({
      ok: false,
      id: call.id,
      name: call.name,
      error,
      kind,
      repairs,
      canonicalArgs: JSON.stringify(
        canonical && typeof canonical === "object" && !Array.isArray(canonical) ? canonical : { _invalid_arguments: snippet(rawText, 2000) },
      ),
    });

    let value: unknown;
    if (typeof call.arguments === "string") {
      let parsed;
      try {
        parsed = parseLooseJson(call.arguments);
      } catch (error) {
        const why = error instanceof LooseJsonError ? error.message : String(error);
        return failure(
          "bad_json",
          `The arguments of your ${call.name || "tool"} call aren't valid JSON (${why}), so it was not run. You sent: ${snippet(call.arguments)}\nSend the call again with the arguments as one JSON object.`,
        );
      }
      if (parsed.endedInString || (options.cutOff && parsed.truncated)) {
        const big = /^(?:write|edit|createfile|writefile)$/i.test(normKey(call.name));
        return failure(
          "truncated",
          `Your ${call.name || "tool"} call was cut off before its arguments were complete${options.cutOff ? " (your reply reached the output token limit)" : ""}, so it was not run. ${
            big
              ? "Write a long file in parts: write the first part, then append the rest with bash (cat >> file <<'EOF' … EOF), or make several smaller edits."
              : "Send it again, shorter."
          }`,
        );
      }
      if (parsed.repairs.length) {
        repairs.json = true;
        repairs.notes.push(...parsed.repairs.map((r) => `JSON: ${r}`));
      }
      value = parsed.value;
    } else {
      repairs.argsObject = true;
      value = call.arguments;
    }

    let name = call.name;
    if (EDITOR_NAMES.has(normKey(name)) && value && typeof value === "object" && !Array.isArray(value)) {
      const translated = translateEditor(value as Record<string, unknown>);
      if ("error" in translated) return failure("schema", translated.error, value);
      name = translated.name;
      value = translated.args;
      repairs.translated = true;
      repairs.notes.push(`translated a ${call.name} call to ${name}`);
    }
    const resolved = this.resolve(name);
    if (!resolved) {
      return failure(
        "unknown_tool",
        `There is no tool named "${call.name}". The tools are: ${this.names.join(", ")}. Call one of them${/^(?:python|ipython|code_interpreter|jupyter)/i.test(call.name) ? " (to run code, write it to a file and run it with bash)" : ""}.`,
        value,
      );
    }
    const tool = resolved.tool;
    if (resolved.repaired && !repairs.translated) {
      repairs.name = true;
      repairs.notes.push(`read tool name "${call.name}" as ${tool.name}`);
    }

    if (typeof value === "string" || Array.isArray(value)) {
      // A bare value for a tool with one required parameter: bash "ls", read "src/a.ts".
      const required = tool.parameters.required ?? [];
      if (required.length === 1) {
        value = { [required[0]!]: value };
        repairs.args = true;
        repairs.notes.push(`read a bare value as ${required[0]}`);
      }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return failure("schema", `The arguments of ${tool.name} must be a JSON object. ${tool.name} takes: ${summarizeSchema(tool.parameters)}.`);
    }

    // Other names for the parameters.
    const props = tool.parameters.properties ?? {};
    const canonical = new Map(Object.keys(props).map((k) => [normKey(k), k]));
    let args: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      if (key in props) {
        args[key] = v;
        continue;
      }
      const k = normKey(key);
      const target = canonical.get(k) ?? tool.argAliases?.[k];
      if (target && !(target in (value as Record<string, unknown>)) && !(target in args)) {
        args[target] = v;
        repairs.args = true;
        repairs.notes.push(`read argument "${key}" as "${target}"`);
      } else {
        args[key] = v;
      }
    }
    if (tool.normalize) {
      const before = repairs.notes.length;
      args = tool.normalize(args, repairs.notes);
      if (repairs.notes.length > before) repairs.args = true;
    }
    const checked = validate(tool.parameters, args);
    if (checked.repairs.length) {
      repairs.args = true;
      repairs.notes.push(...checked.repairs);
    }
    if (!checked.ok) {
      return failure(
        "schema",
        `Invalid arguments for ${tool.name}: ${checked.errors.join("; ")}. ${tool.name} takes: ${summarizeSchema(tool.parameters)}.`,
        args,
      );
    }
    const final = checked.value as Record<string, unknown>;
    return { ok: true, id: call.id, tool, args: final, repairs, canonicalArgs: JSON.stringify(final) };
  }
}
