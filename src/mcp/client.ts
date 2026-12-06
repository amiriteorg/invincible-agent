/**
 * A minimal MCP client: enough of the Model Context Protocol to use a server's tools. Two transports:
 *
 * - stdio: the server is a process, its messages newline-delimited JSON on stdin/stdout;
 * - Streamable HTTP: each message is a POST; a reply comes back as JSON or as a server-sent-event stream (which may
 *   also carry the server's own requests and notifications); the session id the server gives at initialize goes on
 *   every later request, with the negotiated protocol version.
 *
 * Lifecycle: initialize, notifications/initialized, tools/list (every page), then tools/call as the model asks;
 * a call that is cancelled is followed by notifications/cancelled. The server's ping is answered; anything else it
 * asks for is refused (this client offers no roots, sampling or elicitation).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { NAME, VERSION } from "../version.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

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

type Message = { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };

/** Sends one message; replies (and the server's own messages) come back through `receive`. */
interface Transport {
  send(message: Message): Promise<void>;
  close(): Promise<void>;
  /** Why the transport ended, once it has. */
  readonly closedReason: string | null;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

export interface McpServerSpec {
  name: string;
  transport: "stdio" | "http";
  /** stdio */
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** http */
  url?: string;
  headers?: Record<string, string>;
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

  private constructor(name: string) {
    this.name = name;
  }

  /** Connects, initializes, and lists the server's tools. */
  static async connect(spec: McpServerSpec, options: { timeoutMs?: number } = {}): Promise<McpConnection> {
    const connection = new McpConnection(spec.name);
    connection.transport = spec.transport === "stdio" ? connection.stdio(spec) : connection.http(spec);
    const timeoutMs = options.timeoutMs ?? 30_000;
    try {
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
          this.notify("notifications/cancelled", { requestId: id, reason: "timed out" }).catch(() => {});
          reject(new McpError(`${method} got no answer within ${Math.round(options.timeoutMs! / 1000)} s`));
        }, options.timeoutMs);
      }
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.transport.send({ jsonrpc: "2.0", id, method, params }).catch((error: Error) => {
        this.pending.get(id)?.reject(error instanceof McpError ? error : new McpError(error.message));
      });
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
      if (message.error) pending.reject(new McpError(`${message.error.message ?? "error"}${message.error.code !== undefined ? ` (code ${message.error.code})` : ""}`, message.error.code));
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

  private stdio(spec: McpServerSpec): Transport {
    let closedReason: string | null = null;
    const child: ChildProcess = spawn(spec.command!, spec.args ?? [], { cwd: spec.cwd, env: spec.env ?? process.env, stdio: ["pipe", "pipe", "pipe"] });
    let buffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      buffer += chunk;
      let at: number;
      while ((at = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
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
    const ended = (reason: string): void => {
      if (closedReason) return;
      closedReason = reason;
      this.failAll(reason);
    };
    child.on("error", (error) => ended(`could not run ${spec.command}: ${error.message}`));
    child.on("exit", (code, signal) => ended(`the server exited (${signal ?? `code ${code}`})`));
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
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((r) => child.once("exit", () => r()));
          child.kill("SIGTERM");
          const quit = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]);
          if (!quit) child.kill("SIGKILL");
        }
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
    return {
      get closedReason() {
        return closedReason;
      },
      send: async (message) => {
        if (closedReason) throw new McpError(closedReason);
        let response: Response;
        try {
          response = await fetch(spec.url!, { method: "POST", headers: headers(), body: JSON.stringify(message), signal: controller.signal });
        } catch (error) {
          throw new McpError(`could not reach ${spec.url}: ${(error as Error).message}`);
        }
        const id = response.headers.get("mcp-session-id");
        if (id) sessionId = id;
        if (response.status === 202 || response.status === 204) return;
        if (!response.ok) {
          const body = (await response.text().catch(() => "")).slice(0, 300);
          if (response.status === 404 && sessionId) closedReason = "the server ended the session";
          throw new McpError(`HTTP ${response.status} from ${spec.url}${body ? `: ${body}` : ""}`);
        }
        const type = response.headers.get("content-type") ?? "";
        if (type.includes("text/event-stream") && response.body) {
          // The reply, and anything the server sends before it, as events; the stream ends after the reply.
          const decoder = new TextDecoder();
          let buffer = "";
          let data: string[] = [];
          const dispatch = (): void => {
            if (!data.length) return;
            try {
              take(JSON.parse(data.join("\n")));
            } catch {
              // not JSON
            }
            data = [];
          };
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            buffer += decoder.decode(chunk, { stream: true });
            let at: number;
            while ((at = buffer.indexOf("\n")) !== -1) {
              const line = buffer.slice(0, at).replace(/\r$/, "");
              buffer = buffer.slice(at + 1);
              if (line === "") dispatch();
              else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
            }
          }
          dispatch();
          return;
        }
        const text = await response.text();
        if (text.trim()) {
          try {
            take(JSON.parse(text));
          } catch {
            throw new McpError(`the reply from ${spec.url} wasn't JSON`);
          }
        }
      },
      close: async () => {
        if (!closedReason) closedReason = "closed";
        this.failAll("closed");
        if (sessionId) {
          // Ending the session is a courtesy; a server that doesn't take DELETE says 405.
          await fetch(spec.url!, { method: "DELETE", headers: headers(), signal: AbortSignal.timeout(2000) }).catch(() => {});
        }
        controller.abort();
      },
    };
  }
}
