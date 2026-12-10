/**
 * An MCP server's tools as the agent's own: named mcp__<server>__<tool> (what models trained on Claude Code expect,
 * and within the 64 characters function names may have), described with their server, run through the session's
 * permission gate unless the server marks them read-only, their results turned into text.
 */
import { fail, ok, type Tool } from "../tools/types.ts";
import type { JsonSchema } from "../util/schema.ts";
import { formatInt, preview } from "../util/text.ts";
import type { McpCallResult, McpConnection } from "./client.ts";

const CALL_TIMEOUT_MS = 300_000;

/** A model-safe name, unique among `taken`. */
export function mcpToolName(server: string, tool: string, taken: Set<string>): string {
  const clean = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const base = `mcp__${clean(server)}__${clean(tool)}`.slice(0, 64);
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base.slice(0, 64 - String(n).length - 1)}_${n}`;
  taken.add(name);
  return name;
}

/** A tool result's content as text: text as is, anything else described. */
export function contentText(result: McpCallResult | undefined): string {
  const parts: string[] = [];
  for (const c of result?.content ?? []) {
    switch (c.type) {
      case "text":
        parts.push(c.text ?? "");
        break;
      case "image":
      case "audio":
        parts.push(
          `[${c.type}: ${c.mimeType ?? "of unknown type"}, about ${formatInt(Math.floor(((c.data?.length ?? 0) * 3) / 4))} bytes; this agent doesn't read ${c.type}s]`,
        );
        break;
      case "resource_link":
        parts.push(`[resource: ${c.name ?? ""} ${c.uri ?? ""}]`.replace(/\s+\]/, "]"));
        break;
      case "resource":
        parts.push(
          c.resource?.text !== undefined
            ? `[resource ${c.resource.uri ?? ""}]\n${c.resource.text}`
            : `[binary resource ${c.resource?.uri ?? ""}${c.resource?.mimeType ? ` (${c.resource.mimeType})` : ""}]`,
        );
        break;
      default:
        parts.push(`[${String(c.type)} content]`);
    }
  }
  if (!parts.length && result?.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent, null, 2));
  return parts.join("\n") || "(no content)";
}

/** An input schema the providers take: an object schema, without the meta keys some of them refuse. */
function inputSchema(schema: Record<string, unknown> | undefined): JsonSchema {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return { type: "object", properties: {} };
  const { $schema: _meta, ...rest } = schema;
  return { ...(rest as JsonSchema), type: "object", properties: (rest.properties as JsonSchema["properties"]) ?? {} };
}

export function mcpTools(connections: readonly McpConnection[], taken: Set<string>): Tool[] {
  const tools: Tool[] = [];
  for (const connection of connections) {
    for (const tool of connection.tools) {
      const label = tool.annotations?.title ?? tool.title ?? tool.name;
      const readOnly = tool.annotations?.readOnlyHint === true;
      tools.push({
        name: mcpToolName(connection.name, tool.name, taken),
        description: `${(tool.description ?? label).slice(0, 1500)} (tool "${tool.name}" of the MCP server "${connection.name}")`,
        parameters: inputSchema(tool.inputSchema),
        readOnly,
        kind: readOnly ? "read" : "other",
        title: (args) => `${connection.name}: ${label}${Object.keys(args).length ? ` ${preview(JSON.stringify(args), 60)}` : ""}`,
        async run(args, ctx) {
          if (!readOnly) {
            const allowed = await ctx.permissions.ask("command", {
              toolCallId: ctx.callId,
              title: `${connection.name}: ${label}`,
              toolKind: "other",
              rawInput: args,
            });
            if (!allowed) return fail("The user declined this tool call. Don't make it again; choose another approach or explain what you need.");
          }
          try {
            const result = await connection.callTool(tool.name, args, { signal: ctx.signal, timeoutMs: CALL_TIMEOUT_MS });
            const text = contentText(result);
            return result?.isError ? fail(text) : ok(text);
          } catch (error) {
            return fail(`The MCP server "${connection.name}" couldn't run ${tool.name}: ${(error as Error).message}`);
          }
        },
      });
    }
  }
  return tools;
}
