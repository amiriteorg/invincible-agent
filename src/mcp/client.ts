/**
 * A minimal MCP client: enough of the Model Context Protocol to use a server's tools. Three transports:
 *
 * - stdio: the server is a process, its messages newline-delimited JSON on stdin/stdout;
 * - Streamable HTTP: each message is a POST; a reply comes back as JSON or as a server-sent-event stream (which may
 *   also carry the server's own requests and notifications); the session id the server gives at initialize goes on
 *   every later request, with the negotiated protocol version;
 * - ACP (the ACP RFD "MCP-over-ACP"): the server belongs to the ACP client, and each request goes to it as an
 *   `mcp/message` request on the ACP connection. That binding has no MCP handshake: no initialize, just requests.
 *
 * Lifecycle: initialize, notifications/initialized, tools/list (every page), then tools/call as the model asks;
 * a call that is cancelled is followed by notifications/cancelled. The server's ping is answered; anything else it
 * asks for is refused (this client offers no roots, sampling or elicitation).
 *
 * A server can't take more than its share: a stdio server runs in a process group of its own, stopped as a whole; a
 * message (a stdio line, an HTTP reply, one server-sent event) may take at most MAX_MESSAGE_BYTES, and one that runs
 * past it fails the connection; and an HTTP redirect isn't followed, as it would take the request's headers along.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { setMaxListeners } from "node:events";
import { guardedKill } from "../util/kill.ts";
import { NAME, VERSION } from "../version.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** The most one message from a server may take, in bytes. */
export const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

const size = (bytes: number): string => (bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.round(bytes / 1024)} KB`);

/**
 * Splits bytes into lines, holding no more than `max` bytes of one. Lines are split before they are decoded: in UTF-8
 * a newline byte is never part of another character.
 */
class Lines {
  private readonly max: number;
  private parts: Uint8Array[] = [];
  private held = 0;

  constructor(max: number) {
    this.max = max;
  }

  /** The lines this chunk ends, or null once a line runs past `max` bytes. */
  push(chunk: Uint8Array): string[] | null {
    const lines: string[] = [];
    let start = 0;
    for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, start)) {
      if (this.held + at - start > this.max) return null;
      this.parts.push(chunk.subarray(start, at));
      lines.push(Buffer.concat(this.parts).toString("utf8"));
      this.parts = [];
      this.held = 0;
      start = at + 1;
    }
    this.held += chunk.length - start;
    if (this.held > this.max) return null;
    if (start < chunk.length) this.parts.push(chunk.subarray(start));
    return lines;
  }
}

/** Whether fetch failed because the server redirected (with `redirect: "error"`). */
const redirected = (error: unknown): boolean => /redirect/i.test(String((error as { cause?: { message?: unknown } })?.cause?.message ?? ""));

/**
 * A server's URL as messages show it, and a scrub for other text that may repeat it (an error from fetch, a server's
 * reply). Both leave out the parts a token can sit in: credentials, query and fragment. Messages reach the model and
 * the transcript.
 */
function urlInMessages(url: string): { shown: string; scrub(text: string): string } {
  const cut = url.search(/[?#]/);
  const base = cut === -1 ? url : url.slice(0, cut);
  const rest = cut === -1 ? "" : url.slice(cut + 1);
  const credentials = /^[a-z][\w+.-]*:\/\/([^/]*)@/i.exec(base)?.[1] ?? "";
  const shown = credentials ? base.replace(`${credentials}@`, "") : base;
  let href = url;
  try {
    href = new URL(url).href;
  } catch {
    // not a URL fetch takes: shown as given, less those parts
  }
  const parts = [rest, credentials, credentials.slice(credentials.indexOf(":") + 1)];
  for (const pair of rest.split(/[&#]/)) {
    const value = pair.slice(pair.indexOf("=") + 1);
    parts.push(value);
    try {
      parts.push(decodeURIComponent(value.replace(/\+/g, " ")));
    } catch {
      // not percent-encoded properly: the value as written is enough
    }
  }
  // A short value (a page number, a language) is no secret, and taking it out would garble the message.
  const secrets = [...new Set(parts)].filter((part) => part.length >= 6).sort((a, b) => b.length - a.length);
  return {
    shown,
    scrub: (text) => secrets.reduce((t, secret) => t.split(secret).join("…"), text.split(url).join(shown).split(href).join(shown)),
  };
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

export interface McpContent {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; blob?: string; mimeType?: string };
}

export interface McpCallResult {
  content?: McpContent[];
  structuredContent?: unknown;
  isError?: boolean;
}

export class McpError extends Error {
  readonly code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "McpError";
    this.code = code;
  }
}

type Message = {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

/**
 * Sends one message; replies (and the server's own messages) come back through `receive`. `abandoned` aborts when its
 * request is given up on (timed out or cancelled): a reply still streaming in stops being read.
 */
interface Transport {
  send(message: Message, abandoned?: AbortSignal): Promise<void>;
  close(): Promise<void>;
  /** Why the transport ended, once it has. */
  readonly closedReason: string | null;
  /** Whether a request's reply comes in before its send settles (HTTP): one that hasn't by then never will. */
  readonly repliesInSend?: boolean;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

/**
 * Sends one MCP request to a server the ACP client offers, and gives its MCP outcome: `{ result }`, or `{ error }` for
 * an MCP error. It rejects when the ACP request itself failed (the server is gone, the request was cancelled).
 */
export type AcpMcpCall = (
  method: string,
  params: Record<string, unknown> | null,
  signal?: AbortSignal,
) => Promise<{ result: unknown } | { error: { code: number; message: string; data?: unknown } }>;

export interface McpServerSpec {
  name: string;
  transport: "stdio" | "http" | "acp";
  /** stdio */
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** http */
  url?: string;
  headers?: Record<string, string>;
  /** acp */
  acp?: AcpMcpCall;
}

export class McpConnection {
  readonly name: string;
  tools: McpTool[] = [];
  serverInfo: { name?: string; version?: string } = {};
  instructions: string | undefined;
  private transport!: Transport;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  /** What the server wrote on stderr (stdio), for error messages. */
  stderr = "";
  private readonly maxMessageBytes: number;

  private constructor(name: string, maxMessageBytes: number) {
    this.name = name;
    this.maxMessageBytes = maxMessageBytes;
  }

  /** Connects, initializes, and lists the server's tools. `maxMessageBytes` is for tests. */
  static async connect(spec: McpServerSpec, options: { timeoutMs?: number; maxMessageBytes?: number } = {}): Promise<McpConnection> {
    const connection = new McpConnection(spec.name, options.maxMessageBytes ?? MAX_MESSAGE_BYTES);
    connection.transport = spec.transport === "stdio" ? connection.stdio(spec) : spec.transport === "acp" ? connection.overAcp(spec) : connection.http(spec);
    const timeoutMs = options.timeoutMs ?? 30_000;
    try {
      if (spec.transport === "acp") {
        // No handshake over ACP: the binding's requests carry what initialize would have.
        connection.negotiated = true;
        connection.tools = await connection.listTools(timeoutMs);
        return connection;
      }
      const init = (await connection.request(
        "initialize",
        { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: NAME, version: VERSION } },
        { timeoutMs },
      )) as { protocolVersion?: string; serverInfo?: { name?: string; version?: string }; instructions?: string };
      connection.serverInfo = init?.serverInfo ?? {};
      connection.instructions = typeof init?.instructions === "string" ? init.instructions : undefined;
      if (typeof init?.protocolVersion === "string") connection.protocolVersion = init.protocolVersion;
      connection.negotiated = true;
      await connection.notify("notifications/initialized");
      connection.tools = await connection.listTools(timeoutMs);
      return connection;
    } catch (error) {
      await connection.close();
      const detail = connection.stderr.trim() ? ` (stderr: ${connection.stderr.trim().slice(-500)})` : "";
      throw new McpError(`MCP server "${spec.name}" didn't start: ${(error as Error).message}${detail}`);
    }
  }

  /** The protocol version the server answered with (sent back on every HTTP request after initialize). */
  protocolVersion = MCP_PROTOCOL_VERSION;
  private negotiated = false;

  private async listTools(timeoutMs: number): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const result = (await this.request("tools/list", cursor ? { cursor } : {}, { timeoutMs })) as { tools?: McpTool[]; nextCursor?: string };
      for (const tool of result?.tools ?? []) if (tool && typeof tool.name === "string") tools.push(tool);
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<McpCallResult> {
    return (await this.request("tools/call", { name, arguments: args }, options)) as McpCallResult;
  }

  async close(): Promise<void> {
    for (const p of this.pending.values()) p.reject(new McpError("the connection closed"));
    this.pending.clear();
    await this.transport?.close();
  }

  private request(method: string, params: unknown, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> {
    const id = this.nextId++;
    const abandon = new AbortController();
    return new Promise<unknown>((resolve, reject) => {
      if (this.transport.closedReason) {
        reject(new McpError(this.transport.closedReason));
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const onAbort = (): void => {
        done();
        abandon.abort();
        // Tell the server to stop working on it.
        this.notify("notifications/cancelled", { requestId: id, reason: "cancelled by the agent" }).catch(() => {});
        reject(new McpError("cancelled"));
      };
      this.pending.set(id, {
        resolve: (r) => {
          done();
          resolve(r);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      if (options.timeoutMs) {
        timer = setTimeout(() => {
          done();
          abandon.abort();
          this.notify("notifications/cancelled", { requestId: id, reason: "timed out" }).catch(() => {});
          reject(new McpError(`${method} got no answer within ${Math.round(options.timeoutMs! / 1000)} s`));
        }, options.timeoutMs);
      }
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.transport.send({ jsonrpc: "2.0", id, method, params }, abandon.signal).then(
        () => {
          if (this.transport.repliesInSend) this.pending.get(id)?.reject(new McpError("the server ended its reply without an answer"));
        },
        (error: Error) => {
          this.pending.get(id)?.reject(error instanceof McpError ? error : new McpError(error.message));
        },
      );
    });
  }

  private notify(method: string, params?: unknown): Promise<void> {
    return this.transport.send({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  /** A message from the server: a reply to us, or its own request or notification. */
  private receive(message: Message): void {
    if (!message || typeof message !== "object") return;
    if (message.method === undefined && message.id !== undefined && message.id !== null) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      if (message.error)
        pending.reject(
          new McpError(`${message.error.message ?? "error"}${message.error.code !== undefined ? ` (code ${message.error.code})` : ""}`, message.error.code),
        );
      else pending.resolve(message.result);
      return;
    }
    if (message.method !== undefined && message.id !== undefined && message.id !== null) {
      const reply: Message =
        message.method === "ping"
          ? { jsonrpc: "2.0", id: message.id, result: {} }
          : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `${message.method} is not supported by this client` } };
      this.transport.send(reply).catch(() => {});
    }
    // Notifications (list_changed, logging, progress) need nothing from us: the tools are fixed for the session.
  }

  private failAll(reason: string): void {
    for (const p of this.pending.values()) p.reject(new McpError(reason));
    this.pending.clear();
  }

  private tooLarge(): string {
    return `the server sent a message over ${size(this.maxMessageBytes)}, so the connection was closed`;
  }

  /**
   * The ACP client's own server: each request is one `mcp/message` request on the ACP connection, its outcome handed
   * back as the reply. Notifications and replies to the server have no way there and are dropped: a cancelled request
   * is cancelled through its ACP request instead (the abandoned signal).
   */
  private overAcp(spec: McpServerSpec): Transport {
    const call = spec.acp!;
    let closedReason: string | null = null;
    return {
      send: async (message, abandoned) => {
        if (closedReason) throw new McpError(closedReason);
        if (message.method === undefined || message.id === undefined || message.id === null) return;
        const id = message.id;
        call(message.method, (message.params as Record<string, unknown> | undefined) ?? null, abandoned).then(
          (outcome) => {
            if (closedReason) return;
            // The limit stdio and HTTP hold a message to, on the outcome as it would be sent.
            if (Buffer.byteLength(JSON.stringify(outcome) ?? "") > this.maxMessageBytes) {
              closedReason = this.tooLarge();
              this.failAll(closedReason);
              return;
            }
            this.receive("error" in outcome ? { jsonrpc: "2.0", id, error: outcome.error } : { jsonrpc: "2.0", id, result: outcome.result });
          },
          (error: { code?: unknown; message?: unknown }) =>
            this.receive({
              jsonrpc: "2.0",
              id,
              error: { code: typeof error?.code === "number" ? error.code : -32603, message: String(error?.message ?? "the ACP client didn't answer") },
            }),
        );
      },
      close: async () => {
        closedReason ??= "the connection closed";
      },
      get closedReason() {
        return closedReason;
      },
    };
  }

  private stdio(spec: McpServerSpec): Transport {
    let closedReason: string | null = null;
    // Detached, the server leads a process group of its own, which its pid names: stopping the group stops what the
    // server started too (a server run through npx or a shell is several processes).
    const child: ChildProcess = spawn(spec.command!, spec.args ?? [], {
      cwd: spec.cwd,
      env: spec.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const group = child.pid;
    let stopping: Promise<void> | undefined;
    /** Stops the server's process group: SIGTERM, then SIGKILL for whatever is still there 2 s later. */
    const stop = (): Promise<void> =>
      (stopping ??= (async () => {
        if (group === undefined || !guardedKill(-group, "SIGTERM")) return;
        for (let waited = 0; guardedKill(-group, 0); waited += 50) {
          if (waited >= 2000) {
            guardedKill(-group, "SIGKILL");
            return;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
      })());
    const ended = (reason: string): void => {
      if (closedReason) return;
      closedReason = reason;
      this.failAll(reason);
    };
    const lines = new Lines(this.maxMessageBytes);
    child.stdout!.on("data", (chunk: Buffer) => {
      const got = lines.push(chunk);
      if (!got) {
        child.stdout!.destroy();
        ended(this.tooLarge());
        void stop();
        return;
      }
      for (const raw of got) {
        const line = raw.trim();
        if (!line) continue;
        try {
          this.receive(JSON.parse(line) as Message);
        } catch {
          // a line that isn't JSON (a server printing to stdout): ignored
        }
      }
    });
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    child.stdin!.on("error", () => {});
    child.on("error", (error) => ended(`could not run ${spec.command}: ${error.message}`));
    child.on("exit", (code, signal) => {
      ended(`the server exited (${signal ?? `code ${code}`})`);
      // What it started may outlive it (a wrapper that ended before its server): stopped now, while the group's id is
      // still theirs (an id isn't given to another process while its group has a member).
      void stop();
    });
    return {
      get closedReason() {
        return closedReason;
      },
      send: async (message) => {
        if (closedReason) throw new McpError(closedReason);
        child.stdin!.write(`${JSON.stringify(message)}\n`);
      },
      close: async () => {
        ended("closed");
        child.stdin!.end();
        await stop();
      },
    };
  }

  private http(spec: McpServerSpec): Transport {
    let closedReason: string | null = null;
    let sessionId: string | null = null;
    const controller = new AbortController();
    const headers = (): Record<string, string> => ({
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(spec.headers ?? {}),
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...(this.negotiated ? { "mcp-protocol-version": this.protocolVersion } : {}),
    });
    const take = (data: unknown): void => {
      for (const m of Array.isArray(data) ? data : [data]) this.receive(m as Message);
    };
    const max = this.maxMessageBytes;
    /** A message ran past the limit: the connection fails, requests in flight too. */
    const overflow = (): McpError => {
      const reason = this.tooLarge();
      closedReason ??= reason;
      this.failAll(reason);
      controller.abort();
      return new McpError(reason);
    };
    /** A reply's body as text, or null if it runs past `limit` bytes (the rest isn't read). */
    const read = async (response: Response, limit: number): Promise<string | null> => {
      if (!response.body) return "";
      const parts: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.length;
        if (total > limit) return null;
        parts.push(chunk);
      }
      return Buffer.concat(parts).toString("utf8");
    };
    const { shown: where, scrub } = urlInMessages(spec.url!);
    // Every request in flight listens to the connection's signal: more than ten at once is no leak.
    setMaxListeners(0, controller.signal);
    /**
     * The connection's signal, joined with the request's own when it has one. (Not AbortSignal.any: on Node 22 that
     * keeps each joined signal alive as long as the connection's.)
     */
    const joined = (abandoned: AbortSignal | undefined): { signal: AbortSignal; release(): void } => {
      if (!abandoned) return { signal: controller.signal, release: () => {} };
      const both = new AbortController();
      const abort = (): void => both.abort();
      for (const signal of [controller.signal, abandoned]) {
        if (signal.aborted) both.abort();
        else signal.addEventListener("abort", abort, { once: true });
      }
      return {
        signal: both.signal,
        release: () => {
          controller.signal.removeEventListener("abort", abort);
          abandoned.removeEventListener("abort", abort);
        },
      };
    };
    return {
      repliesInSend: true,
      get closedReason() {
        return closedReason;
      },
      send: async (message, abandoned) => {
        if (closedReason) throw new McpError(closedReason);
        const { signal, release } = joined(abandoned);
        try {
          let response: Response;
          try {
            response = await fetch(spec.url!, { method: "POST", headers: headers(), body: JSON.stringify(message), signal, redirect: "error" });
          } catch (error) {
            if (redirected(error))
              throw new McpError(
                `${where} answered with a redirect, which isn't followed (an MCP endpoint doesn't redirect, and the request's headers would go along)`,
              );
            throw new McpError(`could not reach ${where}: ${scrub((error as Error).message)}`);
          }
          const id = response.headers.get("mcp-session-id");
          if (id) sessionId = id;
          if (response.status === 202 || response.status === 204) return;
          if (!response.ok) {
            const body = scrub((await read(response, 64 * 1024).catch(() => "")) ?? "").slice(0, 300);
            if (response.status === 404 && sessionId) closedReason = "the server ended the session";
            throw new McpError(`HTTP ${response.status} from ${where}${body ? `: ${body}` : ""}`);
          }
          const type = response.headers.get("content-type") ?? "";
          if (type.includes("text/event-stream") && response.body) {
            // The reply, and anything the server sends before it, as events; the stream ends after the reply.
            const lines = new Lines(max);
            let data: string[] = [];
            let held = 0;
            const dispatch = (): void => {
              if (data.length) {
                try {
                  take(JSON.parse(data.join("\n")));
                } catch {
                  // not JSON
                }
              }
              data = [];
              held = 0;
            };
            for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
              const got = lines.push(chunk);
              if (!got) throw overflow();
              for (const raw of got) {
                const line = raw.replace(/\r$/, "");
                if (line === "") dispatch();
                else if (line.startsWith("data:")) {
                  const value = line.slice(5).replace(/^ /, "");
                  // An event's data lines count together: one that never ends (no blank line) is cut off too.
                  held += Buffer.byteLength(value) + 1;
                  if (held > max) throw overflow();
                  data.push(value);
                }
              }
            }
            dispatch();
            return;
          }
          const text = await read(response, max);
          if (text === null) throw overflow();
          if (text.trim()) {
            try {
              take(JSON.parse(text));
            } catch {
              throw new McpError(`the reply from ${where} wasn't JSON`);
            }
          }
        } finally {
          release();
        }
      },
      close: async () => {
        if (!closedReason) closedReason = "closed";
        this.failAll("closed");
        if (sessionId) {
          // Ending the session is a courtesy; a server that doesn't take DELETE says 405.
          await fetch(spec.url!, { method: "DELETE", headers: headers(), signal: AbortSignal.timeout(2000), redirect: "error" }).catch(() => {});
        }
        controller.abort();
      },
    };
  }
}
