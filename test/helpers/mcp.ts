/** MCP servers for tests: the stdio fixture's path, a Streamable HTTP server, and a bare HTTP server for one test. */
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { MCP_PROTOCOL_VERSION } from "../../src/mcp/client.ts";
import { ROOT } from "./run.ts";

export const STDIO_FIXTURE = join(ROOT, "test", "fixtures", "mcp-stdio-server.mjs");

export interface HttpMcp {
  url: string;
  requests: { method: string; headers: IncomingHttpHeaders; body: Record<string, unknown> | null }[];
  close(): Promise<void>;
}

/** A Streamable HTTP MCP server: a session id at initialize, required (with the protocol version) after it. */
export async function startHttpMcp(): Promise<HttpMcp> {
  const requests: HttpMcp["requests"] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      requests.push({ method: req.method ?? "", headers: req.headers, body });
      if (req.method === "DELETE") {
        res.writeHead(200).end();
        return;
      }
      if (body?.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-123" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "remote" } },
          }),
        );
        return;
      }
      if (req.headers["mcp-session-id"] !== "sess-123" || req.headers["mcp-protocol-version"] !== MCP_PROTOCOL_VERSION) {
        res.writeHead(400, { "content-type": "text/plain" }).end("missing session or protocol version");
        return;
      }
      if (body?.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (body.method === "tools/list") {
        // As a stream, with a log notification before the reply.
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "listing" } })}\n\n`,
        );
        res.end(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "echo", description: "Echo text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } })}\n\n`,
        );
        return;
      }
      if (body.method === "tools/call") {
        const args = (body.params as { arguments: { text: string } }).arguments;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: `echo: ${args.text}` }] } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/** An HTTP server for one test: `handle` gets each request with its JSON body. */
export async function serve(
  handle: (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown> | null) => void,
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => handle(req, res, raw ? (JSON.parse(raw) as Record<string, unknown>) : null));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
