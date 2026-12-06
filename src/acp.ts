/**
 * `invincible-agent acp`: the Agent Client Protocol on stdin/stdout, for editors and Invincible Wrangler.
 *
 * - initialize, session/new, session/prompt, session/cancel, session/set_mode, session/close;
 * - session/update: agent_message_chunk and agent_thought_chunk as the model streams, tool_call and
 *   tool_call_update (with diffs for edits), and plan;
 * - session/request_permission before edits and commands when the session's mode asks for it ("ask": both;
 *   "accept-edits": commands only; "auto", the default: neither), and before a file tool touches a path outside the
 *   session's folder unless --allow-outside;
 * - the client's file system (fs/read_text_file, fs/write_text_file) when it offers it, so edits go through its
 *   buffers;
 * - the MCP servers session/new names (stdio and HTTP; not the older SSE transport): their tools join the session's
 *   as mcp__<server>__<tool>, and their instructions join the system prompt.
 *
 * Nothing but the protocol is ever written to stdout: commands write to files, notes go to stderr.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  agent as acpAgent,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type ClientCapabilities,
  type ContentBlock,
  type McpServer,
  type McpServerStdio,
  type SessionModeState,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
} from "@agentclientprotocol/sdk";
import type { AgentConfig, PermissionMode } from "./config.ts";
import { Transcript, type AgentEvent, type EventSink } from "./agent/events.ts";
import { AgentSession } from "./agent/session.ts";
import { createProvider } from "./providers/index.ts";
import { defaultTools } from "./tools/index.ts";
import { localFiles } from "./tools/paths.ts";
import { ToolRegistry } from "./tools/registry.ts";
import { McpConnection, type McpServerSpec } from "./mcp/client.ts";
import { mcpTools } from "./mcp/tools.ts";
import { ShellSession } from "./tools/shell.ts";
import type { FileAccess, Permission, PermissionGate } from "./tools/types.ts";
import { formatDuration, preview } from "./util/text.ts";
import { NAME, VERSION } from "./version.ts";

const MODES: SessionModeState["availableModes"] = [
  { id: "auto", name: "Auto", description: "Edits and commands run without asking." },
  { id: "accept-edits", name: "Accept edits", description: "Edits run without asking; commands ask first." },
  { id: "ask", name: "Ask", description: "Edits and commands ask first." },
];

/** An event marked with its session, for a transcript shared by several. */
const tagged = (event: AgentEvent, session: string): AgentEvent => Object.assign({ session }, event);

const isMode = (value: unknown): value is PermissionMode => value === "auto" || value === "ask" || value === "accept-edits";

interface AcpSession {
  id: string;
  /** The session's MCP servers. */
  mcp: McpConnection[];
  /** What the client should hear at the first prompt (an MCP server that failed to start). */
  notices: string[];
  cwd: string;
  mode: PermissionMode;
  alwaysAllow: Set<Permission>;
  shell: ShellSession;
  tools: ToolRegistry;
  agent: AgentSession;
  controller: AbortController | null;
  client: AgentContext | null;
  /** Updates go out in order, and all of them before the prompt's response. */
  updates: Promise<void>;
}

/** The prompt's content blocks as one request. */
export function promptText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
      case "resource_link": {
        let where = block.uri;
        try {
          if (block.uri.startsWith("file://")) where = fileURLToPath(block.uri);
        } catch {
          // keep the URI
        }
        parts.push(`[Attached: ${block.title ?? block.name} (${where})]`);
        break;
      }
      case "resource": {
        const resource = block.resource as { uri: string; text?: string };
        parts.push(typeof resource.text === "string" ? `<attached uri="${resource.uri}">\n${resource.text}\n</attached>` : `[Attached binary content: ${resource.uri}]`);
        break;
      }
      case "image":
        parts.push("[An image was attached; this agent can't see images.]");
        break;
      case "audio":
        parts.push("[Audio was attached; this agent can't hear it.]");
        break;
      default:
        break;
    }
  }
  return parts.join("\n\n").trim();
}

function stopReason(status: string): StopReason {
  switch (status) {
    case "done":
      return "end_turn";
    case "cancelled":
      return "cancelled";
    case "max_turns":
      return "max_turn_requests";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}

/**
 * The environment an MCP server's process gets: ours, without the keys the shell doesn't see either (unless passed
 * through by name), with the variables the client set for it.
 */
function serverEnv(config: AgentConfig, extra: readonly { name: string; value: string }[]): NodeJS.ProcessEnv {
  const hidden = new Set(config.hiddenEnv);
  const passed = new Set(config.passEnv);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (!passed.has(key) && (hidden.has(key) || key.startsWith("INVINCIBLE_AGENT_") || (config.apiKey !== undefined && value === config.apiKey))) continue;
    env[key] = value;
  }
  for (const { name, value } of extra) env[name] = value;
  return env;
}

export async function runAcp(config: AgentConfig): Promise<number> {
  /** Starts a session's MCP servers, all at once; one that fails is left out and said so. */
  const connectMcpServers = async (servers: readonly McpServer[], cwd: string): Promise<{ connections: McpConnection[]; notices: string[] }> => {
    const notices: string[] = [];
    const specs: McpServerSpec[] = [];
    for (const server of servers) {
      if ("type" in server && server.type === "sse") {
        notices.push(`MCP server "${server.name}" uses the SSE transport, which this agent doesn't support (it takes stdio and HTTP servers): left out.`);
      } else if ("type" in server && server.type === "http") {
        specs.push({ name: server.name, transport: "http", url: server.url, headers: Object.fromEntries((server.headers ?? []).map((h) => [h.name, h.value])) });
      } else {
        const stdio = server as McpServerStdio;
        specs.push({ name: stdio.name, transport: "stdio", command: stdio.command, args: stdio.args ?? [], env: serverEnv(config, stdio.env ?? []), cwd });
      }
    }
    const settled = await Promise.allSettled(specs.map((spec) => McpConnection.connect(spec)));
    const connections: McpConnection[] = [];
    for (const result of settled) {
      if (result.status === "fulfilled") connections.push(result.value);
      else notices.push(`${(result.reason as Error).message} Its tools are not available in this session.`);
    }
    return { connections, notices };
  };

  for (const warning of config.warnings) process.stderr.write(`invincible-agent: ${warning}\n`);
  const sessions = new Map<string, AcpSession>();
  let clientCaps: ClientCapabilities = {};
  const transcript = config.transcript ? new Transcript(config.transcript) : undefined;

  const send = (s: AcpSession, update: SessionUpdate): void => {
    const client = s.client;
    if (!client) return;
    s.updates = s.updates.then(() => client.notify("session/update", { sessionId: s.id, update })).catch(() => {});
  };

  const bridge = (s: AcpSession): EventSink => ({
    emit(event: AgentEvent) {
      transcript?.emit(tagged(event, s.id));
      switch (event.type) {
        case "tool_call": {
          const tool = s.tools.get(event.name);
          const args = (event.args && typeof event.args === "object" ? event.args : {}) as Record<string, unknown>;
          let title = event.name;
          try {
            if (tool) title = tool.title(args);
          } catch {
            // a title is only for show
          }
          send(s, {
            sessionUpdate: "tool_call",
            toolCallId: event.id,
            title,
            kind: tool?.kind ?? "other",
            status: "in_progress",
            rawInput: event.args,
          });
          break;
        }
        case "tool_result": {
          const full = s.agent.lastResults.get(event.id);
          const content: ToolCallContent[] = [];
          if (full?.diff && !event.is_error) content.push({ type: "diff", path: full.diff.path, oldText: full.diff.oldText, newText: full.diff.newText });
          content.push({ type: "content", content: { type: "text", text: event.content } });
          send(s, {
            sessionUpdate: "tool_call_update",
            toolCallId: event.id,
            status: event.is_error ? "failed" : "completed",
            content,
            ...(full?.locations?.length ? { locations: full.locations } : {}),
            rawOutput: { is_error: event.is_error, ...(event.exit_code !== undefined ? { exit_code: event.exit_code } : {}) },
          });
          break;
        }
        case "plan":
          send(s, { sessionUpdate: "plan", entries: event.items.map((i) => ({ content: i.text, priority: "medium", status: i.status })) });
          break;
        case "retry":
          send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `\n[retrying in ${formatDuration(event.wait_ms)}: ${preview(event.reason, 160)}]\n` } });
          break;
        case "notice":
          send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `\n[${event.message}]\n` } });
          break;
        default:
          break;
      }
    },
  });

  const gate = (s: AcpSession): PermissionGate => ({
    async ask(kind, request) {
      if (kind === "outside") {
        if (config.allowOutside) return true;
      } else if (s.mode === "auto" || (s.mode === "accept-edits" && kind === "edit")) return true;
      if (s.alwaysAllow.has(kind)) return true;
      const client = s.client;
      if (!client) return false;
      await s.updates;
      const always = kind === "edit" ? "Allow all edits" : kind === "command" ? "Allow all commands" : "Always allow outside the folder";
      try {
        const response = await client.request(
          "session/request_permission",
          {
            sessionId: s.id,
            toolCall: {
              toolCallId: request.toolCallId,
              title: request.title,
              kind: request.toolKind,
              status: "pending",
              rawInput: request.rawInput,
              ...(request.diff ? { content: [{ type: "diff" as const, path: request.diff.path, oldText: request.diff.oldText, newText: request.diff.newText }] } : {}),
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "allow_always", name: always, kind: "allow_always" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
          s.controller ? { cancellationSignal: s.controller.signal } : {},
        );
        if (response.outcome.outcome !== "selected") return false;
        if (response.outcome.optionId === "allow_always") {
          s.alwaysAllow.add(kind);
          return true;
        }
        return response.outcome.optionId === "allow_once";
      } catch {
        return false;
      }
    },
  });

  const files = (s: AcpSession): FileAccess => {
    const canRead = clientCaps.fs?.readTextFile === true;
    const canWrite = clientCaps.fs?.writeTextFile === true;
    if (!canRead && !canWrite) return localFiles;
    return {
      viaClient: canRead,
      async readText(abs) {
        if (!canRead || !s.client) return localFiles.readText(abs);
        const response = await s.client.request("fs/read_text_file", { sessionId: s.id, path: abs });
        return response.content;
      },
      async writeText(abs, content) {
        if (!canWrite || !s.client) return localFiles.writeText(abs, content);
        await mkdir(dirname(abs), { recursive: true }).catch(() => {});
        await s.client.request("fs/write_text_file", { sessionId: s.id, path: abs, content });
      },
    };
  };

  const app = acpAgent({ name: NAME })
    .onRequest("initialize", ({ params }) => {
      clientCaps = params.clientCapabilities ?? {};
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { close: {} },
        },
        agentInfo: { name: NAME, title: "Invincible-agent", version: VERSION },
        authMethods: [],
      };
    })
    .onRequest("authenticate", () => ({}))
    .onRequest("session/new", async ({ params }) => {
      if (!isAbsolute(params.cwd) || !existsSync(params.cwd) || !statSync(params.cwd).isDirectory()) {
        throw RequestError.invalidParams({ cwd: params.cwd }, "cwd must be an absolute path to an existing folder");
      }
      const cwd = realpathSync(params.cwd);
      const meta = (params._meta ?? {}) as Record<string, unknown>;
      const asked = meta.mode ?? meta.permissionMode;
      const id = randomUUID();
      const { connections, notices } = await connectMcpServers(params.mcpServers ?? [], cwd);
      for (const notice of notices) process.stderr.write(`invincible-agent: ${notice}\n`);
      const shell = new ShellSession({ cwd, hideEnv: config.hiddenEnv, hideValues: config.apiKey ? [config.apiKey] : [], passEnv: config.passEnv });
      const builtIn = defaultTools({ defaultTimeoutS: config.bashTimeoutS });
      const tools = connections.length ? new ToolRegistry([...builtIn.tools, ...mcpTools(connections, new Set(builtIn.names))]) : builtIn;
      const s = {
        id,
        cwd,
        mode: isMode(asked) ? asked : config.mode,
        alwaysAllow: new Set<Permission>(),
        shell,
        tools,
        mcp: connections,
        notices,
        controller: null,
        client: null,
        updates: Promise.resolve(),
      } as unknown as AcpSession;
      const serverInstructions = Object.fromEntries(connections.filter((c) => c.instructions).map((c) => [c.name, c.instructions!]));
      s.agent = new AgentSession({
        provider: createProvider(config),
        tools,
        shell,
        root: cwd,
        allowOutside: config.allowOutside,
        files: files(s),
        permissions: gate(s),
        maxTurns: config.maxTurns,
        contextWindow: config.contextWindow,
        reserveTokens: Math.min(config.maxOutputTokens, Math.floor(config.contextWindow / 4)),
        price: config.price,
        priceSource: config.priceSource,
        interactive: true,
        defaultTimeoutS: config.bashTimeoutS,
        serverInstructions,
        sink: bridge(s),
        stream: {
          onText: (text) => send(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
          onReasoning: (text) => send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }),
        },
      });
      sessions.set(id, s);
      return { sessionId: id, modes: { currentModeId: s.mode, availableModes: MODES } };
    })
    .onRequest("session/set_mode", ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw RequestError.sessionNotFound(params.sessionId);
      if (!isMode(params.modeId)) throw RequestError.invalidParams({ modeId: params.modeId }, "unknown mode");
      s.mode = params.modeId;
      return {};
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw RequestError.sessionNotFound(params.sessionId);
      if (s.agent.busy) throw RequestError.invalidRequest(undefined, "a prompt is already running in this session");
      s.client = client;
      if (s.notices.length) {
        send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `${s.notices.map((n) => `[${n}]`).join("\n")}\n` } });
        s.notices = [];
      }
      const request = promptText(params.prompt);
      if (!request) return { stopReason: "end_turn" };
      const controller = new AbortController();
      s.controller = controller;
      try {
        const result = await s.agent.run(request, { signal: controller.signal, ...(config.timeoutS ? { timeoutMs: config.timeoutS * 1000 } : {}) });
        transcript?.emit(tagged({ type: "notice", turn: result.turns, kind: "prompt_done", message: `${result.status}${result.error ? `: ${result.error}` : ""}` }, s.id));
        if (result.status === "error" || result.status === "timeout") {
          send(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n\n[${result.status === "timeout" ? "Stopped: time limit" : "Stopped by an error"}: ${result.error ?? "unknown"}]` } });
        }
        await s.updates;
        return { stopReason: stopReason(result.status) };
      } finally {
        s.controller = null;
      }
    })
    .onNotification("session/cancel", ({ params }) => {
      sessions.get(params.sessionId)?.controller?.abort();
    })
    .onRequest("session/close", async ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (s) {
        s.controller?.abort();
        sessions.delete(params.sessionId);
        await Promise.all([s.shell.dispose(), ...s.mcp.map((c) => c.close())]);
      }
      return {};
    });

  const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
  const connection = app.connect(stream);
  await connection.closed;
  for (const s of sessions.values()) {
    s.controller?.abort();
    await Promise.all([s.shell.dispose(), ...s.mcp.map((c) => c.close())]);
  }
  transcript?.close();
  return 0;
}
