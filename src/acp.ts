/**
 * `invincible-agent acp`: the Agent Client Protocol on stdin/stdout, for editors and Invincible Wrangler.
 *
 * - initialize, session/new, session/prompt, session/cancel, session/set_mode, session/close;
 * - images attached to a prompt, for a model shown images (as the read tool shows image files);
 * - session/update: agent_message_chunk and agent_thought_chunk as the model streams, tool_call and
 *   tool_call_update (with diffs for edits), plan, and usage_update after each model request (the tokens in context,
 *   the window, and the session's cost so far when the price is known);
 * - session/request_permission before edits and commands when the session's mode asks for it ("ask": both;
 *   "accept-edits": commands, except those that only read inside the session's folder; "auto", the default:
 *   neither; "plan" refuses, without a question, edits and every command but those that only read, so the agent
 *   plans until the user switches the mode), before a destructive command (in auto, only one that reaches past the session's folder: git push
 *   --force, rm -r outside it, disks), and before a file tool touches a path outside the folder unless --allow-outside;
 * - the client's file system (fs/read_text_file, fs/write_text_file) when it offers it, so edits go through its
 *   buffers;
 * - the MCP servers session/new names (stdio, HTTP, and the client's own over this connection, the ACP RFD
 *   "MCP-over-ACP"; not the older SSE transport): their tools join the session's as mcp__<server>__<tool>, and their
 *   instructions join the system prompt;
 * - the models to choose from as the config option "model": --models on the one endpoint, or a list with a key each and
 *   smart routing over them (INVINCIBLE_AGENT_ROUTES), a change of model being told as a thought;
 * - slash commands, offered with available_commands_update: /compact (the conversation summarized now), /init (an
 *   AGENTS.md written for the repository) and /review (the changes reviewed).
 *
 * Nothing but the protocol is ever written to stdout: commands write to files, notes go to stderr.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  agent as acpAgent,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type AvailableCommand,
  type ClientCapabilities,
  type ContentBlock,
  type McpServer,
  type McpServerStdio,
  type SessionConfigOption,
  type SessionModeState,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
  isMcpServerAcp,
  McpOverAcpCaller,
  // The unstable entry: the same protocol, with MCP servers a client offers over ACP itself ("type": "acp", the
  // ACP RFD "MCP-over-ACP"), which the stable schema refuses in session/new.
} from "@agentclientprotocol/sdk/unstable";
import { choicesOf, configForChoice, hostKeyVar, keptChoice, keysOf, KNOWN_KEY_VARS, localEndpoint, type AgentConfig, type PermissionMode } from "./config.ts";
import type { Rests } from "./agent/router.ts";
import { SMART } from "./routes.ts";
import { readKeyFile } from "./providers/credentials.ts";
import { Transcript, type AgentEvent, type EventSink } from "./agent/events.ts";
import { AgentSession } from "./agent/session.ts";
import { findInstructions } from "./agent/instructions.ts";
import { knownSecrets, secretFinder, secretMasker } from "./util/secrets.ts";
import { initRequest, reviewRequest } from "./agent/prompt.ts";
import { createRouter, modelSettings } from "./providers/index.ts";
import { defaultTools } from "./tools/index.ts";
import { localFiles } from "./tools/paths.ts";
import { ToolRegistry } from "./tools/registry.ts";
import type { McpConnection, McpServerSpec } from "./mcp/client.ts";
import { connectServers, serverEnv, sseNotice } from "./mcp/connect.ts";
import { mcpTools } from "./mcp/tools.ts";
import { keptUsage, page, SessionStore, type RequestUsage, type SessionSummary, type SessionUsage, type StoredSession } from "./sessions.ts";
import { ShellSession } from "./tools/shell.ts";
import type { FileAccess, Permission, PermissionGate } from "./tools/types.ts";
import { formatDuration, formatInt, formatUsd, plural, preview } from "./util/text.ts";
import { imageInfo } from "./util/images.ts";
import { MAX_IMAGE_BYTES, MAX_IMAGE_SIDE } from "./tools/files.ts";
import type { ImageBlock } from "./providers/types.ts";
import { NAME, VERSION } from "./version.ts";

const MODES: SessionModeState["availableModes"] = [
  {
    id: "auto",
    name: "Auto",
    description: "Edits and commands run without asking, but for destructive ones that reach past the folder (git push --force, rm -r outside it, disks).",
  },
  {
    id: "accept-edits",
    name: "Accept edits",
    description: "Edits, and commands that only read inside the folder, run without asking; other commands ask first.",
  },
  { id: "ask", name: "Ask", description: "Edits and commands ask first." },
  {
    id: "plan",
    name: "Plan",
    description:
      "Only reading runs: the agent studies the task and replies with a plan. Edits, and commands that change anything, are refused. Switch to another mode to have it carried out.",
  },
];

/** Before each request in plan mode: what the model may do, and how the plan becomes the work. */
const PLAN_MODE =
  "[Plan mode: only reading runs. Edits, and commands that change anything, are refused. Study what you need, then reply with a plan: the steps, the files you would change, and how you would check the result. The user switches the mode to have you carry it out.]";

/** An environment variable an env_var method asks a client to set. */
interface AuthVar {
  name: string;
  label: string;
}

type AuthMethodSpec = { id: string; name: string; description: string } & ({ type: "agent" } | { type: "env_var"; vars: AuthVar[] });

/**
 * How a client can give this agent what it needs. It has no sign-in: it reads its model, endpoint and key from its
 * environment. So there is one agent method, which the ACP registry requires (an agent or terminal method) and whose
 * authenticate checks the key for the agent's endpoint is set. Then come env_var methods that name the variables it
 * reads for each kind of endpoint, so a client that still takes them can ask for each by name. ACP dropped env_var
 * on 2026-07-27, and its SDKs now read one as an agent method, so authenticate answers for those ids too.
 */
export const AUTH_METHODS: readonly AuthMethodSpec[] = [
  {
    id: "environment",
    name: "Environment variables",
    description:
      "Invincible-agent has no sign-in: it reads its model, endpoint and API key from its environment (INVINCIBLE_AGENT_MODEL, INVINCIBLE_AGENT_BASE_URL, and the key's variable). This checks the key for its endpoint is set, and names what is missing.",
    type: "agent",
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    description: "DeepSeek's API, with your key.",
    type: "env_var",
    vars: [
      { name: "INVINCIBLE_AGENT_BASE_URL", label: "Base URL: https://api.deepseek.com" },
      { name: "DEEPSEEK_API_KEY", label: "API key" },
    ],
  },
  {
    id: "anthropic",
    name: "Anthropic",
    description: "Claude models on Anthropic's API, with your API key.",
    type: "env_var",
    vars: [{ name: "ANTHROPIC_API_KEY", label: "API key" }],
  },
  {
    id: "gemini",
    name: "Gemini",
    description: "Gemini models on Google's OpenAI-compatible endpoint, with a Gemini API key from Google AI Studio.",
    type: "env_var",
    vars: [
      { name: "INVINCIBLE_AGENT_BASE_URL", label: "Base URL: https://generativelanguage.googleapis.com/v1beta/openai" },
      { name: "GEMINI_API_KEY", label: "API key" },
    ],
  },
  {
    id: "openai-compatible",
    name: "OpenAI-compatible endpoint",
    description: "Any Chat Completions API: its base URL and its key.",
    type: "env_var",
    vars: [
      { name: "INVINCIBLE_AGENT_BASE_URL", label: "Base URL" },
      { name: "INVINCIBLE_AGENT_API_KEY", label: "API key" },
    ],
  },
];

/**
 * What a sign-in method needs that the agent's environment doesn't give, by variable: a setting it started without
 * (its model, or the base URL the model needs), an env_var method's own variables, then the key for the agent's
 * endpoint (none for a server on this machine). A key file, when one is given, is where the key comes from: it counts
 * while it holds a key (whatever the endpoint), and a method's key variable isn't asked for. Empty: ready.
 */
export function missingFor(method: AuthMethodSpec, config: Pick<AgentConfig, "apiKey" | "apiKeyFile" | "baseUrl" | "unset">, env: NodeJS.ProcessEnv): string[] {
  const settings = config.unset ?? [];
  const fileGivesKey = config.apiKeyFile ? "key" in readKeyFile(config.apiKeyFile) : null;
  const asked = (name: string): boolean => !env[name]?.trim() && !settings.includes(name) && !(fileGivesKey !== null && KNOWN_KEY_VARS.includes(name));
  const own = method.type === "env_var" ? method.vars.map((v) => v.name).filter(asked) : [];
  if (settings.length > 0 || own.length > 0) return [...settings, ...own];
  if (fileGivesKey !== null) return fileGivesKey ? [] : ["INVINCIBLE_AGENT_API_KEY_FILE"];
  if (config.apiKey || localEndpoint(config.baseUrl)) return [];
  return [hostKeyVar(config.baseUrl) ?? "INVINCIBLE_AGENT_API_KEY"];
}

/** Variable names as a sentence names them: "A", "A and B", "A, B and C". */
const named = (names: readonly string[]): string => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * The slash commands offered to the client. A prompt that starts with one runs it, the rest of its first text being
 * the command's input (slashCommand): /init and /review give the model a request written out in full; /compact
 * compacts the conversation, with no request.
 */
const COMMANDS: AvailableCommand[] = [
  {
    name: "compact",
    description: "Summarize the conversation so far, keeping the last reply, to free the context window.",
    input: { hint: "what the summary should keep (optional)" },
  },
  {
    name: "init",
    description: "Write an AGENTS.md for this repository: its layout, commands and conventions, for agents to read.",
    input: { hint: "what else it should cover (optional)" },
  },
  {
    name: "review",
    description: "Review the changes not committed yet (or the branch's commits) for bugs, without changing anything.",
    input: { hint: "what to review instead (optional): a commit, a branch, files" },
  },
];

/** The requests /init and /review give the model, from the command's input. */
const COMMAND_REQUESTS: Record<string, (input: string) => string> = { init: initRequest, review: reviewRequest };

/** What the model is told, before the request, at the first prompt after one the agent stopped in the middle of. */
const INTERRUPTED =
  "[The previous prompt was interrupted: the agent stopped before it ended. The conversation goes on from the last tool call that started or ended; a call marked interrupted may have done all of its work, part of it, or none. Check where things stand before carrying on.]";

/** The slash command a prompt starts with ("/review the last commit"), and the rest of its first text: its input. */
export function slashCommand(blocks: readonly ContentBlock[]): { name: string; input: string } | null {
  const first = blocks[0];
  if (first?.type !== "text") return null;
  const match = /^\s*\/([a-z]+)(\s[\s\S]*)?$/i.exec(first.text);
  const name = match?.[1]?.toLowerCase();
  if (!name || !COMMANDS.some((c) => c.name === name)) return null;
  return { name, input: (match![2] ?? "").trim() };
}

/** An event marked with its session, for a transcript shared by several. */
const tagged = (event: AgentEvent, session: string): AgentEvent => Object.assign({ session }, event);

const isMode = (value: unknown): value is PermissionMode => value === "auto" || value === "ask" || value === "accept-edits" || value === "plan";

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
  /** What the client was sent (streamed text joined) and the user's prompts, kept for session/load. */
  record: SessionUpdate[];
  /** For usage_update, and kept with the session so a loaded one goes on from its total. */
  usage: SessionUsage;
  /** The session's choice of model (choicesOf, session/set_config_option), and the window of the one it is on. */
  model: string;
  contextWindow: number;
  /** The session's model is shown images: those attached to a prompt, and image files the read tool reads. */
  images: boolean;
  /** The session's spend ceiling in USD (_meta[BUDGET_KEY], else --max-budget-usd), or null for none. */
  maxBudgetUsd: number | null;
  created: string;
  /** Its last prompt was cut off (the agent stopped mid-prompt): its next prompt tells the model so. */
  interrupted?: boolean;
  /** Deleted (session/delete): never written again, though a prompt in flight ends after. */
  deleted?: boolean;
}

/** Sessions in one page of session/list. */
const LIST_PAGE = 100;

/** The text of a streamed chunk of the agent's, to join with the next. */
const chunkText = (u: SessionUpdate): string | null =>
  (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") && u.content.type === "text" ? u.content.text : null;

/** The prompt's content blocks as one request, its images left as notes. */
export function promptText(blocks: readonly ContentBlock[]): string {
  return promptParts(blocks, false).text;
}

/** An attached image as the model is shown it, or why it can't be: the read tool's formats and limits hold. */
function attachedImage(block: { data?: string; mimeType?: string; uri?: string | null }): ImageBlock | string {
  if (!block.data) return block.uri ? `only a link to it was given (${block.uri})` : "it holds no data";
  // Every 4 characters of base64 are at most 3 bytes: one too large is refused before it is decoded.
  const most = Math.floor(block.data.length / 4) * 3;
  if (most > MAX_IMAGE_BYTES) return `it is about ${formatInt(most)} bytes, more than the ${formatInt(MAX_IMAGE_BYTES)} an image may be`;
  const bytes = Buffer.from(block.data, "base64");
  const info = imageInfo(bytes);
  if (!info) return `it isn't a PNG, JPEG, GIF or WebP image (${block.mimeType ?? "no type given"})`;
  if (bytes.length > MAX_IMAGE_BYTES) return `it is ${formatInt(bytes.length)} bytes, more than the ${formatInt(MAX_IMAGE_BYTES)} an image may be`;
  if (info.width > MAX_IMAGE_SIDE || info.height > MAX_IMAGE_SIDE) return `it is ${info.width}×${info.height}, more than ${MAX_IMAGE_SIDE} pixels a side`;
  return { mediaType: info.mediaType, data: bytes.toString("base64"), width: info.width, height: info.height };
}

/**
 * The prompt's content blocks as one request: its text and, for a model shown images, the attached images it can be
 * shown. An image it can't be shown becomes a note in the text saying why.
 */
export function promptParts(blocks: readonly ContentBlock[], showImages: boolean): { text: string; images: ImageBlock[] } {
  const parts: string[] = [];
  const images: ImageBlock[] = [];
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
        parts.push(
          typeof resource.text === "string" ? `<attached uri="${resource.uri}">\n${resource.text}\n</attached>` : `[Attached binary content: ${resource.uri}]`,
        );
        break;
      }
      case "image": {
        if (!showImages) {
          parts.push("[An image was attached; this agent can't see images.]");
          break;
        }
        const shown = attachedImage(block);
        if (typeof shown === "string") parts.push(`[An image was attached that can't be shown: ${shown}.]`);
        else images.push(shown);
        break;
      }
      case "audio":
        parts.push("[Audio was attached; this agent can't hear it.]");
        break;
      default:
        break;
    }
  }
  return { text: parts.join("\n\n").trim(), images };
}

/** Where a client sets a session's spend ceiling in USD: _meta of session/new, load, resume, or a prompt (to raise it). */
const BUDGET_KEY = "invincible-agent/maxBudgetUsd";
const COST_KEY = "invincible-agent/costUsd";

/** The spend ceiling a request's _meta sets, or undefined for none; one that isn't a number above 0 is refused. */
function budgetFrom(meta: unknown): number | undefined {
  const value = ((meta ?? {}) as Record<string, unknown>)[BUDGET_KEY];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw RequestError.invalidParams({ [BUDGET_KEY]: value }, `${BUDGET_KEY} must be a number above 0`);
  }
  return value;
}

/** ACP's usage for a prompt turn (unstable in the protocol): input counts cache reads and writes, output reasoning. */
interface TurnUsage {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
}

/** A prompt's model requests, added up as ACP's usage for its turn. */
function turnUsage(requests: readonly RequestUsage[]): TurnUsage {
  const u = { totalTokens: 0, inputTokens: 0, outputTokens: 0, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 };
  for (const r of requests) {
    u.inputTokens += r.input_tokens + r.cache_read_tokens + r.cache_write_tokens;
    u.outputTokens += r.output_tokens;
    u.thoughtTokens += r.reasoning_tokens;
    u.cachedReadTokens += r.cache_read_tokens;
    u.cachedWriteTokens += r.cache_write_tokens;
  }
  u.totalTokens = u.inputTokens + u.outputTokens;
  return u;
}

function stopReason(status: string): StopReason {
  switch (status) {
    case "done":
      return "end_turn";
    case "cancelled":
      return "cancelled";
    case "max_turns":
    case "max_budget":
      return "max_turn_requests";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}

export async function runAcp(config: AgentConfig): Promise<number> {
  /** Calls the MCP servers a client offers over the ACP connection itself (the ACP RFD "MCP-over-ACP"). */
  const mcpOverAcp = new McpOverAcpCaller({ clientInfo: { name: NAME, version: VERSION } });
  /**
   * Starts a session's MCP servers, all at once; one that fails is left out and said so. `over`: the client that opened
   * the session, and the session, where a server the client offers over ACP is reached.
   */
  const connectMcpServers = async (
    servers: readonly McpServer[],
    cwd: string,
    over: { client: AgentContext; sessionId: string },
  ): Promise<{ connections: McpConnection[]; notices: string[] }> => {
    const left: string[] = [];
    const specs: McpServerSpec[] = [];
    for (const server of servers) {
      if (isMcpServerAcp(server) && !config.mcpOverAcp) {
        left.push(`MCP server "${server.name}" is offered over the ACP connection, which this agent takes only with --mcp-over-acp`);
      } else if (isMcpServerAcp(server)) {
        const { client, sessionId } = over;
        const serverId = server.serverId;
        specs.push({
          name: server.name,
          transport: "acp",
          acp: (method, params, signal) => mcpOverAcp.request(client, serverId, method, params, { sessionId, ...(signal ? { signal } : {}) }),
        });
      } else if ("type" in server && server.type === "sse") {
        left.push(sseNotice(server.name));
      } else if ("type" in server && server.type === "http") {
        specs.push({
          name: server.name,
          transport: "http",
          url: server.url,
          headers: Object.fromEntries((server.headers ?? []).map((h) => [h.name, h.value])),
        });
      } else {
        const stdio = server as McpServerStdio;
        const extra = Object.fromEntries((stdio.env ?? []).map((e) => [e.name, e.value]));
        specs.push({ name: stdio.name, transport: "stdio", command: stdio.command, args: stdio.args ?? [], env: serverEnv(config, extra), cwd });
      }
    }
    const { connections, notices } = await connectServers(specs, "session");
    return { connections, notices: [...left, ...notices] };
  };

  for (const warning of config.warnings) process.stderr.write(`invincible-agent: ${warning}\n`);
  const sessions = new Map<string, AcpSession>();
  const choices = choicesOf(config);
  /** What smart routing found failing, for every session of this process. */
  const rests: Rests = new Map();
  const isSmart = (choice: string): boolean => choice === SMART && config.routes.length > 0;
  /** Whether a choice is shown images: smart routing's is when any of its models is, as it then picks one of those. */
  const seesImages = (choice: string, settings: AgentConfig): boolean =>
    isSmart(choice) ? config.routes.some((route) => route.config.images) : settings.images;
  let clientCaps: ClientCapabilities = {};
  const transcript = config.transcript ? new Transcript(config.transcript) : undefined;

  const store = config.sessionsDir ? new SessionStore(config.sessionsDir) : null;
  if (store) {
    try {
      const { removed, warning } = store.prepare(config.sessionsKeepDays);
      if (warning) process.stderr.write(`invincible-agent: ${warning}\n`);
      if (removed)
        process.stderr.write(
          `invincible-agent: removed ${removed} kept session${removed === 1 ? "" : "s"} not used in ${config.sessionsKeepDays} days (INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS).\n`,
        );
    } catch (error) {
      process.stderr.write(`invincible-agent: couldn't tidy the sessions folder ${store.dir}: ${(error as Error).message}\n`);
    }
  }
  let saveFailed = false;
  /**
   * No session opens while a setting it needs isn't set (the agent started without a model, say): the client is told
   * which, in data.missing, as authenticate tells it.
   */
  const setUp = (): void => {
    const unset = config.unset ?? [];
    if (unset.length > 0) {
      throw RequestError.authRequired(
        { missing: unset },
        `Invincible-agent isn't set up: it reads its model, endpoint and API key from its environment. Set ${named(unset)} there, and start it again.`,
      );
    }
  };
  /** Saves the session for session/load. A failure is said once, on stderr; the session goes on. */
  const persist = (s: AcpSession, running = false): void => {
    if (!store || s.deleted) return;
    try {
      const history = s.agent.snapshot();
      const title = history.requests[0] ? preview(history.requests[0], 100) : undefined;
      store.save({
        version: 1,
        id: s.id,
        cwd: s.cwd,
        mode: s.mode,
        model: s.model,
        created: s.created,
        updated: new Date().toISOString(),
        ...(title ? { title } : {}),
        usage: s.usage,
        // Kept in the middle of a prompt: a session loaded with this still set was cut off there.
        ...(running ? { running: true as const } : {}),
        history,
        updates: s.record,
      });
    } catch (error) {
      if (!saveFailed) process.stderr.write(`invincible-agent: couldn't keep session ${s.id} for session/load: ${(error as Error).message}\n`);
      saveFailed = true;
    }
  };
  /** Keeps an update for session/load, joining streamed text to the chunk before it. */
  const remember = (s: AcpSession, update: SessionUpdate): void => {
    if (!store) return;
    const last = s.record.at(-1);
    const lastText = last ? chunkText(last) : null;
    const text = chunkText(update);
    if (last && lastText !== null && text !== null && last.sessionUpdate === update.sessionUpdate) {
      s.record[s.record.length - 1] = { ...last, content: { type: "text", text: lastText + text } } as SessionUpdate;
    } else s.record.push(update);
  };
  const notify = (s: AcpSession, update: SessionUpdate): void => {
    const client = s.client;
    if (!client) return;
    s.updates = s.updates.then(() => client.notify("session/update", { sessionId: s.id, update })).catch(() => {});
  };
  const send = (s: AcpSession, update: SessionUpdate): void => {
    remember(s, update);
    notify(s, update);
  };
  /**
   * A session's usage as the client sees it: the context against its window, and the cost when it's known; after a
   * model request, that request's own tokens and cost too, in _meta, for a client (or a log) to check the cost by.
   */
  const usageUpdate = (s: AcpSession, request?: RequestUsage): SessionUpdate => {
    const u = s.usage;
    // Under a spend ceiling, the ceiling and what the session has spent (null when that isn't known).
    const meta = {
      ...(request ? { "invincible-agent/request": request } : {}),
      ...(s.maxBudgetUsd !== null ? { "invincible-agent/budget": { maxBudgetUsd: s.maxBudgetUsd, spentUsd: u.costUsd } } : {}),
    };
    return {
      sessionUpdate: "usage_update",
      used: u.used,
      size: s.contextWindow,
      ...(u.costUsd !== null ? { cost: { amount: u.costUsd, currency: "USD" } } : {}),
      ...(Object.keys(meta).length ? { _meta: meta } : {}),
    };
  };

  /** The session's model as a config option a client can change (category "model"): one of --models. */
  const modelOption = (s: AcpSession): SessionConfigOption => ({
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: s.model,
    options: choices,
  });

  const commandsUpdate: SessionUpdate = { sessionUpdate: "available_commands_update", availableCommands: COMMANDS };

  /** What is left of a session's spend ceiling, or undefined without one; nothing, when its spend so far isn't known. */
  const budgetLeft = (s: AcpSession): number | undefined =>
    s.maxBudgetUsd === null ? undefined : s.usage.costUsd === null ? 0 : s.maxBudgetUsd - s.usage.costUsd;

  /** /compact: the conversation compacted now; the reply says what it came to. */
  const compactNow = async (s: AcpSession, focus: string): Promise<{ stopReason: StopReason }> => {
    const controller = new AbortController();
    s.controller = controller;
    try {
      let done: Awaited<ReturnType<AgentSession["compact"]>> = null;
      let reply: string;
      let kind = "compaction";
      try {
        done = await s.agent.compact(controller.signal, focus, budgetLeft(s));
        if (done) {
          reply = `Compacted: ${plural(done.summarized, "earlier message")} ${done.summarized === 1 ? "is" : "are"} summarized, and the context is about ${formatInt(done.after)} tokens (it was about ${formatInt(done.before)}).`;
        } else {
          reply = "Nothing to compact yet: there is one request and its reply, or less.";
          kind = "compaction_skipped";
        }
      } catch (error) {
        if (controller.signal.aborted) return { stopReason: "cancelled" };
        reply = `Couldn't compact the conversation, which is as it was: ${(error as Error).message}`;
        kind = "compaction_failed";
      }
      // The context as it is now, estimated, until the next model request gives it.
      if (done) s.usage = { ...s.usage, used: done.after };
      transcript?.emit(tagged({ type: "notice", turn: 0, kind, message: reply }, s.id));
      send(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
      if (done) notify(s, usageUpdate(s));
      await s.updates;
      return { stopReason: "end_turn" };
    } finally {
      s.controller = null;
      persist(s);
    }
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
          if (!event.is_error)
            for (const d of full?.diffs ?? (full?.diff ? [full.diff] : []))
              content.push({ type: "diff", path: d.path, oldText: d.oldText, newText: d.newText });
          content.push({ type: "content", content: { type: "text", text: event.content } });
          // A command's output goes in its raw output too: clients that show commands as such (Invincible Wrangler's
          // command cards) read it from there, not from the content.
          const command = s.tools.get(event.name)?.kind === "execute";
          send(s, {
            sessionUpdate: "tool_call_update",
            toolCallId: event.id,
            status: event.is_error ? "failed" : "completed",
            content,
            ...(full?.locations?.length ? { locations: full.locations } : {}),
            rawOutput: {
              is_error: event.is_error,
              ...(event.exit_code !== undefined ? { exit_code: event.exit_code } : {}),
              ...(command ? { output: event.content } : {}),
            },
          });
          break;
        }
        case "plan":
          send(s, { sessionUpdate: "plan", entries: event.items.map((i) => ({ content: i.text, priority: "medium", status: i.status })) });
          break;
        case "retry":
          send(s, {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: `\n[retrying in ${formatDuration(event.wait_ms)}: ${preview(event.reason, 160)}]\n` },
          });
          break;
        case "route":
          s.contextWindow = event.context_window;
          send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `\n[${event.message}]\n` } });
          break;
        case "notice":
          send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `\n[${event.message}]\n` } });
          break;
        case "usage": {
          // The request's prompt and its reply are what the context holds now. The cost adds up over the session's
          // prompts; once a request's price isn't known, neither is the total. Not kept in the record: a loaded
          // session tells its latest usage once instead.
          // The request's own tokens and cost are kept with the session (and given in _meta), so the total can be
          // recomputed from them: the client keeps only the latest usage.
          const cost = s.usage.costUsd;
          const request: RequestUsage = {
            model: event.model,
            at: new Date().toISOString(),
            input_tokens: event.input_tokens,
            cache_read_tokens: event.cache_read_tokens,
            cache_write_tokens: event.cache_write_tokens,
            output_tokens: event.output_tokens,
            reasoning_tokens: event.reasoning_tokens,
            cost_usd: event.cost_usd,
          };
          s.usage = {
            used: event.input_tokens + event.cache_read_tokens + event.cache_write_tokens + event.output_tokens,
            costUsd: cost === null || event.cost_usd === null ? null : cost + event.cost_usd,
            requests: [...(s.usage.requests ?? []), request],
          };
          notify(s, usageUpdate(s, request));
          break;
        }
        default:
          break;
      }
    },
  });

  const gate = (s: AcpSession): PermissionGate => ({
    async ask(kind, request) {
      // Plan mode: only reading runs, without a question. An edit, or a command that isn't read-only, is refused without
      // one: the agent plans, and the user switches the mode to have the plan carried out. A path outside the folder is
      // asked about as in any mode.
      if (s.mode === "plan" && kind !== "outside") return kind === "command" && request.readOnly === true;
      // A destructive command: auto asks only before one that reaches past the session's folder (a remote's history, a
      // path outside the folder, a disk, the machine), having been given the folder; the other modes ask before every
      // one. Each time: no "allow all" covers them, and with no client to ask, they don't run. A commit or a push that
      // would send out what looks like a credential (secret) is asked about the same way, in every mode.
      const destructive = kind === "command" || kind === "secret" ? request.destructive : undefined;
      const danger = destructive && (s.mode !== "auto" || destructive.beyond || destructive.history) ? destructive : undefined;
      const eachTime = danger !== undefined || kind === "secret";
      if (!eachTime) {
        if (kind === "outside") {
          if (config.allowOutside) return true;
        } else if (s.mode === "auto" || (s.mode === "accept-edits" && (kind === "edit" || request.readOnly === true))) return true;
        if (s.alwaysAllow.has(kind)) return true;
      }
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
              title: danger
                ? `${request.title} (destructive: ${danger.what}${danger.beyond ? ", past the session's folder" : danger.history ? ", the repository's history" : ""})`
                : request.title,
              kind: request.toolKind,
              status: "pending",
              rawInput: request.rawInput,
              ...(request.diff
                ? { content: [{ type: "diff" as const, path: request.diff.path, oldText: request.diff.oldText, newText: request.diff.newText }] }
                : {}),
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              ...(eachTime ? [] : [{ optionId: "allow_always", name: always, kind: "allow_always" as const }]),
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
          s.controller ? { cancellationSignal: s.controller.signal } : {},
        );
        if (response.outcome.outcome !== "selected") return false;
        if (response.outcome.optionId === "allow_always" && !eachTime) {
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

  /** A client's folder for a session: an absolute path to an existing folder, as its real path. */
  const folder = (path: string): string => {
    if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) {
      throw RequestError.invalidParams({ cwd: path }, "cwd must be an absolute path to an existing folder");
    }
    return realpathSync(path);
  };

  /** Sessions being loaded, not open yet. */
  const loading = new Set<string>();

  /** A session in a folder, with its MCP servers: a new one, or one carrying on from a stored session. */
  const open = async (
    id: string,
    cwd: string,
    mode: PermissionMode,
    servers: readonly McpServer[],
    client: AgentContext,
    stored?: StoredSession,
  ): Promise<AcpSession> => {
    // A kept session goes on with the model it had, while that one is still offered.
    let choice = config.choice ?? config.model;
    let settings = config;
    const kept = stored?.model ? keptChoice(config, stored.model) : null;
    if (kept !== null && kept !== choice) {
      try {
        settings = configForChoice(config, kept);
        choice = kept;
      } catch (error) {
        process.stderr.write(`invincible-agent: session ${id} goes on with ${choice}, not ${kept}: ${(error as Error).message}\n`);
      }
    }
    const { connections, notices } = await connectMcpServers(servers, cwd, { client, sessionId: id });
    for (const notice of notices) process.stderr.write(`invincible-agent: ${notice}\n`);
    const shell = new ShellSession({ cwd, hideEnv: config.hiddenEnv, hideValues: keysOf(config), passEnv: config.passEnv });
    const builtIn = defaultTools({ defaultTimeoutS: config.bashTimeoutS });
    const tools = connections.length ? new ToolRegistry([...builtIn.tools, ...mcpTools(connections, new Set(builtIn.names))]) : builtIn;
    const s = {
      id,
      cwd,
      mode,
      alwaysAllow: new Set<Permission>(),
      shell,
      tools,
      mcp: connections,
      notices,
      controller: null,
      client: null,
      updates: Promise.resolve(),
      record: stored ? [...stored.updates] : [],
      model: choice,
      contextWindow: settings.contextWindow,
      images: seesImages(choice, settings),
      maxBudgetUsd: config.maxBudgetUsd,
      // A new session has cost nothing yet; a kept one from before usage was kept, an unknown amount.
      usage: stored ? (keptUsage(stored) ?? { used: 0, costUsd: null }) : { used: 0, costUsd: 0 },
      created: stored?.created ?? new Date().toISOString(),
    } as unknown as AcpSession;
    const serverInstructions = Object.fromEntries(connections.filter((c) => c.instructions).map((c) => [c.name, c.instructions!]));
    // Read at each use: a key file's key can change during the session.
    const known = (): string[] => [...keysOf(config), ...knownSecrets(undefined, config.hiddenEnv)];
    s.agent = new AgentSession({
      ...modelSettings(settings),
      ...(isSmart(choice) ? { router: createRouter(config, rests) } : {}),
      tools,
      shell,
      root: cwd,
      allowOutside: config.allowOutside,
      files: files(s),
      permissions: gate(s),
      maxTurns: config.maxTurns,
      interactive: true,
      defaultTimeoutS: config.bashTimeoutS,
      syntaxCheck: config.syntaxCheck,
      serverInstructions,
      ...(config.instructions ? { instructions: findInstructions(cwd) } : {}),
      ...(config.blockRules.length ? { blockRules: config.blockRules } : {}),
      // On by default here (INVINCIBLE_AGENT_MASK_SECRETS=off doesn't mask).
      ...(config.maskSecrets !== false ? { maskSecrets: secretMasker(known) } : {}),
      // Whether masked or not: a commit or push that would send out a credential is asked about.
      findSecrets: secretFinder(known),
      sink: bridge(s),
      // Kept as each tool call starts and ends, so an agent stopped mid-prompt loses no finished work.
      onCheckpoint: () => persist(s, true),
      stream: {
        onText: (text) => send(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
        onReasoning: (text) => send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }),
      },
    });
    if (stored) s.agent.restore(stored.history);
    sessions.set(id, s);
    return s;
  };

  /**
   * A kept session opened again, in its own folder. session/load first shows the client the conversation as it was
   * shown before, and refuses a session that is open; session/resume shows none of it (the client has it) and takes an
   * open session as it is. Both then say where its usage stands, and the model carries on from it.
   */
  const reopen = async (
    method: "session/load" | "session/resume",
    params: { sessionId: string; cwd: string; mcpServers?: McpServer[] | null; _meta?: Record<string, unknown> | null },
    client: AgentContext,
  ): Promise<{ modes: SessionModeState; configOptions: SessionConfigOption[] }> => {
    if (!store) throw RequestError.methodNotFound(method);
    setUp();
    const cwd = folder(params.cwd);
    const id = params.sessionId;
    const replay = method === "session/load";
    const cap = budgetFrom(params._meta);
    const live = sessions.get(id);
    if (live && !replay && live.cwd === cwd) {
      if (cap !== undefined) live.maxBudgetUsd = cap;
      return { modes: { currentModeId: live.mode, availableModes: MODES }, configOptions: [modelOption(live)] };
    }
    if (live || loading.has(id))
      throw RequestError.invalidRequest({ sessionId: id }, live && !replay ? `session ${id} is open in ${live.cwd}` : "this session is already open");
    let stored: StoredSession | null;
    try {
      stored = store.load(id);
    } catch (error) {
      throw RequestError.internalError({ sessionId: id }, (error as Error).message);
    }
    if (!stored) throw RequestError.sessionNotFound(id);
    if (stored.cwd !== cwd) throw RequestError.invalidParams({ cwd: params.cwd }, `session ${id} was in ${stored.cwd}`);
    const meta = (params._meta ?? {}) as Record<string, unknown>;
    const asked = meta.mode ?? meta.permissionMode;
    loading.add(id);
    let s: AcpSession;
    try {
      s = await open(id, cwd, isMode(asked) ? asked : isMode(stored.mode) ? stored.mode : config.mode, params.mcpServers ?? [], client, stored);
    } finally {
      loading.delete(id);
    }
    s.client = client;
    if (cap !== undefined) s.maxBudgetUsd = cap;
    if (replay) for (const update of stored.updates) notify(s, update);
    if (stored.running) {
      s.interrupted = true;
      notify(s, {
        sessionUpdate: "agent_thought_chunk",
        content: {
          type: "text",
          text: "\n[This session's last prompt was interrupted: the agent stopped before it ended. It goes on from where it was kept, as its last tool call started or ended.]\n",
        },
      });
    }
    if (s.usage.used > 0) notify(s, usageUpdate(s));
    notify(s, commandsUpdate);
    await s.updates;
    return { modes: { currentModeId: s.mode, availableModes: MODES }, configOptions: [modelOption(s)] };
  };

  const app = acpAgent({ name: NAME })
    .onRequest("initialize", ({ params }) => {
      clientCaps = params.clientCapabilities ?? {};
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: store !== null,
          promptCapabilities: { image: config.images || config.routes.some((route) => route.config.images), audio: false, embeddedContext: true },
          // acp: the client's own servers over this connection (the ACP RFD "MCP-over-ACP"), only when asked: T3 Code
          // offers its own server that way to an agent that says it takes them, on a draft this binding doesn't speak.
          mcpCapabilities: { http: true, sse: false, acp: config.mcpOverAcp },
          sessionCapabilities: { close: {}, ...(store ? { list: {}, delete: {}, resume: {} } : {}) },
          // A spend ceiling per session (_meta[BUDGET_KEY]), held by this agent: a client needn't match on names.
          _meta: { [BUDGET_KEY]: true },
        },
        agentInfo: { name: NAME, title: "Invincible-agent", version: VERSION },
        authMethods: [...AUTH_METHODS],
      };
    })
    // Signs in to nothing: says whether what the method needs is set, and names what is missing.
    .onRequest("authenticate", ({ params }) => {
      const method = AUTH_METHODS.find((m) => m.id === params.methodId);
      if (!method) throw RequestError.invalidParams({ methodId: params.methodId }, "no such sign-in method");
      const missing = missingFor(method, config, process.env);
      if (missing.length > 0) {
        // Only the key file: what is wrong with it, and no restart needed, as each request reads it.
        const file = config.apiKeyFile && missing.join() === "INVINCIBLE_AGENT_API_KEY_FILE" ? readKeyFile(config.apiKeyFile) : null;
        throw RequestError.authRequired(
          { missing },
          file && "error" in file
            ? `${file.error} Invincible-agent reads that file at each model request: put the key there, with no restart.`
            : `Invincible-agent has no sign-in: it reads its model, endpoint and API key from its environment. Set ${named(missing)} there, and start it again.`,
        );
      }
      return {};
    })
    .onRequest("session/new", async ({ params, client }) => {
      setUp();
      const cwd = folder(params.cwd);
      const meta = (params._meta ?? {}) as Record<string, unknown>;
      const asked = meta.mode ?? meta.permissionMode;
      const cap = budgetFrom(params._meta);
      const s = await open(randomUUID(), cwd, isMode(asked) ? asked : config.mode, params.mcpServers ?? [], client);
      s.client = client;
      if (cap !== undefined) s.maxBudgetUsd = cap;
      persist(s);
      // Its commands once the client knows its id: just after this answer, which goes out first.
      setImmediate(() => notify(s, commandsUpdate));
      return { sessionId: s.id, modes: { currentModeId: s.mode, availableModes: MODES }, configOptions: [modelOption(s)] };
    })
    .onRequest("session/load", async ({ params, client }) => reopen("session/load", params, client))
    .onRequest("session/resume", async ({ params, client }) => reopen("session/resume", params, client))
    .onRequest("session/list", ({ params }) => {
      if (!store) throw RequestError.methodNotFound("session/list");
      let cwd: string | null = null;
      if (params.cwd) {
        if (!isAbsolute(params.cwd)) throw RequestError.invalidParams({ cwd: params.cwd }, "cwd must be an absolute path");
        cwd = existsSync(params.cwd) ? realpathSync(params.cwd) : resolve(params.cwd);
      }
      let listed: ReturnType<typeof page<SessionSummary>>;
      try {
        listed = page(
          store.list().filter((x) => cwd === null || x.cwd === cwd),
          params.cursor,
          LIST_PAGE,
        );
      } catch (error) {
        throw RequestError.invalidParams({ cursor: params.cursor }, (error as Error).message);
      }
      return {
        sessions: listed.items.map((x) => ({ sessionId: x.id, cwd: x.cwd, updatedAt: x.updated, ...(x.title ? { title: x.title } : {}) })),
        ...(listed.next ? { nextCursor: listed.next } : {}),
      };
    })
    .onRequest("session/delete", async ({ params }) => {
      if (!store) throw RequestError.methodNotFound("session/delete");
      const s = sessions.get(params.sessionId);
      if (s) {
        // An open one is closed first, and never written again.
        s.deleted = true;
        s.controller?.abort();
        sessions.delete(s.id);
        await Promise.all([s.shell.dispose(), ...s.mcp.map((c) => c.close())]);
      }
      if (!store.delete(params.sessionId) && !s) throw RequestError.sessionNotFound(params.sessionId);
      return {};
    })
    .onRequest("session/set_config_option", ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw RequestError.sessionNotFound(params.sessionId);
      if (params.configId !== "model") throw RequestError.invalidParams({ configId: params.configId }, "unknown config option: this agent has model");
      const value = (params as { value?: unknown }).value;
      if (typeof value !== "string" || !choices.some((c) => c.value === value)) {
        throw RequestError.invalidParams({ value }, `not one of the models this agent offers: ${choices.map((c) => c.value).join(", ")}`);
      }
      if (s.agent.busy) throw RequestError.invalidRequest(undefined, "a prompt is running in this session: change its model after it");
      if (value !== s.model) {
        let next: AgentConfig;
        try {
          next = configForChoice(config, value);
        } catch (error) {
          throw RequestError.invalidParams({ value }, (error as Error).message);
        }
        s.agent.switchModel(modelSettings(next), isSmart(value) ? createRouter(config, rests) : undefined);
        s.model = value;
        s.contextWindow = next.contextWindow;
        s.images = seesImages(value, next);
        persist(s);
      }
      return { configOptions: [modelOption(s)] };
    })
    .onRequest("session/set_mode", ({ params }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw RequestError.sessionNotFound(params.sessionId);
      if (!isMode(params.modeId)) throw RequestError.invalidParams({ modeId: params.modeId }, "unknown mode");
      s.mode = params.modeId;
      persist(s);
      return {};
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const s = sessions.get(params.sessionId);
      if (!s) throw RequestError.sessionNotFound(params.sessionId);
      if (s.agent.busy) throw RequestError.invalidRequest(undefined, "a prompt is already running in this session");
      // The reply gives the tokens of the requests the prompt makes; none when one's usage wasn't given, rather than a
      // count short of it.
      const requestsBefore = s.usage.requests?.length ?? 0;
      const uncountedBefore = s.agent.uncountedRequests;
      const reply = (stop: StopReason): { stopReason: StopReason; usage?: TurnUsage; _meta?: Record<string, number> } => {
        if (s.agent.uncountedRequests > uncountedBefore) return { stopReason: stop };
        const requests = (s.usage.requests ?? []).slice(requestsBefore);
        // Under smart routing a client can't price the tokens itself: several models may have used them.
        const costs = isSmart(s.model) ? requests.map((r) => r.cost_usd) : [];
        return {
          stopReason: stop,
          usage: turnUsage(requests),
          ...(costs.length && costs.every((cost) => cost !== null) ? { _meta: { [COST_KEY]: costs.reduce((sum, cost) => sum + cost, 0) } } : {}),
        };
      };
      // A prompt may set the session's spend ceiling anew (raise it, say, after a prompt that stopped at it).
      const cap = budgetFrom(params._meta);
      if (cap !== undefined) s.maxBudgetUsd = cap;
      s.client = client;
      if (s.notices.length) {
        send(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `${s.notices.map((n) => `[${n}]`).join("\n")}\n` } });
        s.notices = [];
      }
      const command = slashCommand(params.prompt);
      if (command?.name === "compact") {
        for (const block of params.prompt) remember(s, { sessionUpdate: "user_message_chunk", content: block });
        return reply((await compactNow(s, command.input)).stopReason);
      }
      // /init and /review: the client is shown what the user typed, and the model is given the request in full.
      const blocks = command ? [{ type: "text" as const, text: COMMAND_REQUESTS[command.name]!(command.input) }, ...params.prompt.slice(1)] : params.prompt;
      const { text: asked, images } = promptParts(blocks, s.images);
      // After a prompt cut off by the agent stopping, the model is told before the new request.
      const told = asked && s.mode === "plan" ? `${PLAN_MODE}\n\n${asked}` : asked;
      const request = told && s.interrupted ? `${INTERRUPTED}\n\n${told}` : told;
      if (asked) s.interrupted = false;
      if (!request && !images.length) return reply("end_turn");
      for (const block of params.prompt) remember(s, { sessionUpdate: "user_message_chunk", content: block });
      const controller = new AbortController();
      s.controller = controller;
      try {
        // Under a spend ceiling, the run gets what is left of it: no request starts whose worst case could cross it.
        const left = budgetLeft(s);
        const result = await s.agent.run(request, {
          signal: controller.signal,
          ...(config.timeoutS ? { timeoutMs: config.timeoutS * 1000 } : {}),
          ...(images.length ? { images } : {}),
          ...(left !== undefined ? { maxBudgetUsd: left } : {}),
          ...(s.mode === "plan" || command?.name === "review" ? { hard: true } : {}),
        });
        transcript?.emit(
          tagged({ type: "notice", turn: result.turns, kind: "prompt_done", message: `${result.status}${result.error ? `: ${result.error}` : ""}` }, s.id),
        );
        if (result.status === "error" || result.status === "timeout") {
          send(s, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `\n\n[${result.status === "timeout" ? "Stopped: time limit" : "Stopped by an error"}: ${result.error ?? "unknown"}]`,
            },
          });
        } else if (result.status === "max_budget") {
          const spent = s.usage.costUsd === null ? "an amount not known" : formatUsd(s.usage.costUsd);
          send(s, {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `\n\n[Stopped: the next model request could take this session past its spend ceiling (${formatUsd(s.maxBudgetUsd!)}); it has cost ${spent}.]`,
            },
          });
        }
        await s.updates;
        return reply(stopReason(result.status));
      } finally {
        s.controller = null;
        persist(s);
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

  /**
   * Every session stopped: its prompt, commands, background jobs, terminals and MCP servers. Once: a signal and the
   * client going at the same moment (an editor closing) wait for the same stop, so neither exits before it's done.
   */
  let closing: Promise<void> | null = null;
  const closeAll = (): Promise<void> =>
    (closing ??= (async () => {
      const open = [...sessions.values()];
      sessions.clear();
      await Promise.all(
        open.map(async (s) => {
          s.controller?.abort();
          await Promise.all([s.shell.dispose(), ...s.mcp.map((c) => c.close())]);
        }),
      );
    })());

  // Told to stop (an editor closing it, Ctrl-C): the sessions are stopped as when the client goes, then the agent
  // exits. What they started runs in process groups of their own, so it would outlive an agent that simply died. A
  // second signal, or a stop taking more than 5 s, exits at once.
  let stopping = false;
  const onSignal = (): void => {
    if (stopping) process.exit(1);
    stopping = true;
    setTimeout(() => process.exit(1), 5000).unref();
    void closeAll().finally(() => {
      transcript?.close();
      process.exit(0);
    });
  };
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);

  const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
  const connection = app.connect(stream);
  await connection.closed;
  // The handlers stay while the sessions stop: a signal now waits for the same stop.
  await closeAll();
  for (const signal of signals) process.off(signal, onSignal);
  transcript?.close();
  return 0;
}
