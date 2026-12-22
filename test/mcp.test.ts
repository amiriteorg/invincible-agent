/**
 * The MCP client against a stdio server (a fixture process) and a Streamable HTTP server (in this test), and MCP
 * tools as the agent's own.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { MCP_PROTOCOL_VERSION, McpConnection } from "../src/mcp/client.ts";
import { contentText, mcpToolName, mcpTools } from "../src/mcp/tools.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type ToolContext } from "../src/tools/types.ts";
import { serve, startHttpMcp, STDIO_FIXTURE } from "./helpers/mcp.ts";
import { tempDir } from "./helpers/run.ts";

describe("the MCP client", () => {
  let dir: ReturnType<typeof tempDir>;
  before(() => {
    dir = tempDir();
  });
  after(() => dir.cleanup());

  it("talks to a stdio server: initializes, lists every page of tools, answers its ping, calls and cancels", async () => {
    const logFile = join(dir.path, "stdio.log");
    const mcp = await McpConnection.connect({
      name: "calc",
      transport: "stdio",
      command: process.execPath,
      args: [STDIO_FIXTURE],
      env: { ...process.env, MCP_FIXTURE_LOG: logFile, FIXTURE_GREETING: "hello from the client" },
    });
    try {
      assert.deepEqual(
        mcp.tools.map((t) => t.name),
        ["add", "greet", "fail", "slow", "keys"],
      );
      assert.equal(mcp.serverInfo.name, "fixture");
      assert.equal(mcp.instructions, "Use add for any arithmetic.");
      assert.equal(contentText(await mcp.callTool("add", { a: 2, b: 3 })), "5");
      assert.equal(contentText(await mcp.callTool("greet", {})), "hello from the client");
      const failed = await mcp.callTool("fail", {});
      assert.equal(failed.isError, true);
      const controller = new AbortController();
      const slow = mcp.callTool("slow", {}, { signal: controller.signal });
      setTimeout(() => controller.abort(), 100);
      await assert.rejects(slow, /cancelled/);
      await new Promise((r) => setTimeout(r, 200));
      const log = readFileSync(logFile, "utf8");
      assert.match(log, /^ping answered$/m);
      assert.match(log, /^call add \{"a":2,"b":3\}$/m);
      assert.match(log, /^cancelled \d+$/m);
    } finally {
      await mcp.close();
    }
  });

  it("talks to a Streamable HTTP server: session id, protocol version, headers, replies as a stream, DELETE at the end", async () => {
    const server = await startHttpMcp();
    try {
      const mcp = await McpConnection.connect({ name: "remote", transport: "http", url: server.url, headers: { authorization: "Bearer test-token" } });
      assert.deepEqual(
        mcp.tools.map((t) => t.name),
        ["echo"],
      );
      assert.equal(contentText(await mcp.callTool("echo", { text: "hi" })), "echo: hi");
      await mcp.close();
      assert.ok(
        server.requests.every((r) => r.headers.authorization === "Bearer test-token"),
        "the client's headers go on every request",
      );
      assert.deepEqual(
        server.requests.map((r) => (r.method === "DELETE" ? "DELETE" : String(r.body?.method))),
        ["initialize", "notifications/initialized", "tools/list", "tools/call", "DELETE"],
      );
      assert.equal(server.requests[0]!.headers["mcp-session-id"], undefined);
      assert.equal(server.requests[3]!.headers["mcp-session-id"], "sess-123");
    } finally {
      await server.close();
    }
  });

  it("puts a stdio message that arrives in pieces back together, a character cut between them too", async () => {
    const mcp = await McpConnection.connect({
      name: "pieces",
      transport: "stdio",
      command: process.execPath,
      args: [STDIO_FIXTURE],
      env: { ...process.env, MCP_FIXTURE_SPLIT: "100000" },
    });
    try {
      assert.equal(mcp.instructions, "é".repeat(100_000));
    } finally {
      await mcp.close();
    }
  });

  it("puts an HTTP event that arrives in pieces back together, a character cut between them too", async () => {
    const server = await serve((_req, res, body) => {
      if (body?.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        body.method === "initialize"
          ? { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: "pieces" }, instructions: "é".repeat(100_000) }
          : { tools: [] };
      const bytes = Buffer.from(`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result })}\n\n`);
      const cut = bytes.indexOf(0xc3, bytes.length >> 1) + 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(bytes.subarray(0, cut));
      setTimeout(() => res.end(bytes.subarray(cut)), 50);
    });
    try {
      const mcp = await McpConnection.connect({ name: "pieces", transport: "http", url: server.url });
      assert.equal(mcp.instructions, "é".repeat(100_000));
      await mcp.close();
    } finally {
      await server.close();
    }
  });

  it("says which server didn't start, and why", async () => {
    await assert.rejects(
      McpConnection.connect({ name: "broken", transport: "stdio", command: "/no/such/mcp-server" }),
      /MCP server "broken" didn't start: could not run \/no\/such\/mcp-server/,
    );
    await assert.rejects(
      McpConnection.connect({ name: "nobody", transport: "http", url: "http://127.0.0.1:9/mcp" }),
      /MCP server "nobody" didn't start: could not reach/,
    );
  });
});

describe("an MCP server that misbehaves", () => {
  let dir: ReturnType<typeof tempDir>;
  before(() => {
    dir = tempDir();
  });
  after(() => dir.cleanup());

  const limit = { timeoutMs: 5000, maxMessageBytes: 64 * 1024 };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const gone = async (pid: number): Promise<boolean> => {
    for (let waited = 0; waited < 3000 && alive(pid); waited += 50) await new Promise((r) => setTimeout(r, 50));
    return !alive(pid);
  };
  /** A stdio fixture that starts a child of its own (a sleep), and that child's pid. */
  const withChild = async (name: string): Promise<{ mcp: McpConnection; child: number }> => {
    const logFile = join(dir.path, `${name}.log`);
    const mcp = await McpConnection.connect({
      name,
      transport: "stdio",
      command: process.execPath,
      args: [STDIO_FIXTURE],
      env: { ...process.env, MCP_FIXTURE_LOG: logFile, MCP_FIXTURE_CHILD: "1" },
    });
    return { mcp, child: Number(/^child (\d+)$/m.exec(readFileSync(logFile, "utf8"))![1]) };
  };

  it("doesn't follow a redirect, which would take the client's headers elsewhere", async () => {
    const elsewhere = await startHttpMcp();
    const moved = await serve((_req, res) => res.writeHead(307, { location: elsewhere.url }).end());
    try {
      await assert.rejects(
        McpConnection.connect({ name: "moved", transport: "http", url: moved.url, headers: { "x-api-key": "test-key" } }, limit),
        /MCP server "moved" didn't start: .*answered with a redirect, which isn't followed/,
      );
      assert.deepEqual(elsewhere.requests, [], "nothing reached where it pointed");
    } finally {
      await moved.close();
      await elsewhere.close();
    }
  });

  it("fails a stdio server's connection when a line runs past the limit", async () => {
    await assert.rejects(
      McpConnection.connect(
        {
          name: "flood",
          transport: "stdio",
          command: process.execPath,
          args: [STDIO_FIXTURE],
          env: { ...process.env, MCP_FIXTURE_FLOOD: String(1024 * 1024) },
        },
        limit,
      ),
      /MCP server "flood" didn't start: the server sent a message over 64 KB, so the connection was closed/,
    );
  });

  it("fails an HTTP server's connection when a reply runs past the limit", async () => {
    const big = await serve((_req, res, body) => {
      if (body?.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        body.method === "initialize"
          ? { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: "big" }, instructions: "x".repeat(1024 * 1024) }
          : { tools: [] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
    try {
      await assert.rejects(
        McpConnection.connect({ name: "big", transport: "http", url: big.url }, limit),
        /MCP server "big" didn't start: the server sent a message over 64 KB, so the connection was closed/,
      );
    } finally {
      await big.close();
    }
  });

  it("fails an HTTP server's connection when an event runs past the limit", async () => {
    const endless = await serve((_req, res) => {
      // An event that never ends: line after line of data, and no blank line.
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < 1024; i++) res.write(`data: ${"x".repeat(1000)}\n`);
    });
    try {
      await assert.rejects(
        McpConnection.connect({ name: "endless", transport: "http", url: endless.url }, limit),
        /MCP server "endless" didn't start: the server sent a message over 64 KB, so the connection was closed/,
      );
    } finally {
      await endless.close();
    }
  });

  it("keeps the secrets a URL can carry (its query, its credentials) out of its messages", async () => {
    // A server that answers 404, echoing the path it was asked for, query and all (as Express does).
    const echo = await serve((req, res) => res.writeHead(404, { "content-type": "text/plain" }).end(`Cannot POST ${req.url}`));
    const message = (url: string): Promise<string> =>
      McpConnection.connect({ name: "q", transport: "http", url }, limit).then(
        () => "connected",
        (error: Error) => error.message,
      );
    try {
      const notFound = await message(`${echo.url}?token=sekret-query-1&lang=en`);
      assert.match(notFound, /HTTP 404 from http:\/\/127\.0\.0\.1:\d+\/mcp: Cannot POST \/mcp/);
      const unreachable = await message("http://127.0.0.1:9/mcp?token=sekret-query-2");
      assert.match(unreachable, /could not reach http:\/\/127\.0\.0\.1:9\/mcp: /);
      const credentials = await message("http://someone:sekret-password@127.0.0.1:9/mcp");
      const unparsable = await message("not a url?token=sekret-query-3");
      for (const m of [notFound, unreachable, credentials, unparsable]) assert.doesNotMatch(m, /sekret/, m);
    } finally {
      await echo.close();
    }
  });

  it("stops reading a reply's stream when its request times out or is cancelled", async () => {
    const hungUp: string[] = [];
    const stalling = await serve((_req, res, body) => {
      if (body?.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (body.method !== "tools/call") {
        const result =
          body.method === "initialize" ? { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: "stalling" } } : { tools: [] };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
        return;
      }
      // A reply's stream that never gets to the reply: a comment every 50 ms.
      res.writeHead(200, { "content-type": "text/event-stream" });
      const tick = setInterval(() => res.write(": waiting\n\n"), 50);
      res.on("close", () => {
        clearInterval(tick);
        hungUp.push((body.params as { name: string }).name);
      });
    });
    const mcp = await McpConnection.connect({ name: "stalling", transport: "http", url: stalling.url }, limit);
    try {
      await assert.rejects(mcp.callTool("times-out", {}, { timeoutMs: 300 }), /got no answer/);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 100);
      await assert.rejects(mcp.callTool("cancelled", {}, { signal: controller.signal }), /cancelled/);
      for (let waited = 0; hungUp.length < 2 && waited < 2000; waited += 50) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(hungUp.sort(), ["cancelled", "times-out"], "both streams were let go of");
    } finally {
      await mcp.close();
      await stalling.close();
    }
  });

  it("fails a call at once when its reply ends without the answer", async () => {
    const answers: Record<string, (res: ServerResponse) => void> = {
      accepted: (res) => res.writeHead(202).end(),
      empty: (res) => res.writeHead(200, { "content-type": "application/json" }).end(),
      "stream-ends": (res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(": started\n\n"),
      "another-id": (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 999, result: {} })),
    };
    const silent = await serve((_req, res, body) => {
      if (body?.id === undefined) return void res.writeHead(202).end();
      if (body.method === "tools/call") return answers[(body.params as { name: string }).name]!(res);
      const result = body.method === "initialize" ? { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, serverInfo: { name: "silent" } } : { tools: [] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    });
    const mcp = await McpConnection.connect({ name: "silent", transport: "http", url: silent.url }, limit);
    try {
      for (const name of Object.keys(answers)) await assert.rejects(mcp.callTool(name, {}, { timeoutMs: 2000 }), /ended its reply without an answer/, name);
    } finally {
      await mcp.close();
      await silent.close();
    }
  });

  it("stops what a stdio server started when it closes", async () => {
    const { mcp, child } = await withChild("closes");
    try {
      assert.equal(alive(child), true);
      await mcp.close();
      assert.equal(await gone(child), true, "the server's own child is stopped with it");
    } finally {
      if (alive(child)) process.kill(child, "SIGKILL");
    }
  });

  it("stops what a stdio server started when the server exits on its own", async () => {
    const { mcp, child } = await withChild("exits");
    try {
      assert.equal(alive(child), true);
      await assert.rejects(mcp.callTool("exit", {}), /the server exited \(code 3\)/);
      assert.equal(await gone(child), true, "what it left behind is stopped");
    } finally {
      await mcp.close();
      if (alive(child)) process.kill(child, "SIGKILL");
    }
  });

  describe("a server the ACP client offers over the connection (MCP-over-ACP)", () => {
    const TOOLS = { tools: [{ name: "execute", inputSchema: { type: "object" } }] };
    type Call = NonNullable<Parameters<typeof McpConnection.connect>[0]["acp"]>;
    const offered = (onCall: Call) =>
      McpConnection.connect(
        {
          name: "cad",
          transport: "acp",
          acp: (method, params, signal) => (method === "tools/list" ? Promise.resolve({ result: TOOLS }) : onCall(method, params, signal)),
        },
        { timeoutMs: 5000, maxMessageBytes: 64 * 1024 },
      );

    it("gives the call an MCP error outcome as its error, with the server's code", async () => {
      const cad = await offered(async () => ({ error: { code: -32000, message: "no such body" } }));
      await assert.rejects(cad.callTool("execute", {}), /no such body \(code -32000\)/);
      await cad.close();
    });

    it("gives a failed ACP request as an internal error (-32603), keeping its message", async () => {
      const cad = await offered(() => Promise.reject(new Error("the client went away")));
      await assert.rejects(cad.callTool("execute", {}), /the client went away \(code -32603\)/);
      await cad.close();
    });

    it("cancels a call through its ACP request", async () => {
      let aborted = false;
      const cad = await offered(
        (_method, _params, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("cancelled by the agent"));
            });
          }),
      );
      const stop = new AbortController();
      const call = cad.callTool("execute", {}, { signal: stop.signal });
      stop.abort();
      await assert.rejects(call, /cancelled/);
      assert.equal(aborted, true, "the ACP request was cancelled");
      await cad.close();
    });

    it("fails the connection when a reply runs past the limit, as a stdio or HTTP server's does", async () => {
      const cad = await offered(async () => ({ result: { content: [{ type: "text", text: "x".repeat(100 * 1024) }] } }));
      await assert.rejects(cad.callTool("execute", {}), /the server sent a message over 64 KB, so the connection was closed/);
      await assert.rejects(cad.callTool("execute", {}), /the server sent a message over 64 KB, so the connection was closed/);
      await cad.close();
    });
  });
});

describe("MCP tools as the agent's own", () => {
  it("names them mcp__server__tool, within 64 characters, without clashes", () => {
    const taken = new Set(["bash"]);
    assert.equal(mcpToolName("calc", "add", taken), "mcp__calc__add");
    assert.equal(mcpToolName("calc", "add", taken), "mcp__calc__add_2");
    assert.equal(mcpToolName("my server", "do.thing", taken), "mcp__my_server__do_thing");
    assert.equal(mcpToolName("s".repeat(40), "t".repeat(40), taken).length, 64);
  });

  it("runs them, asks permission unless read-only, and turns results into text", async () => {
    const dir = tempDir();
    const shell = new ShellSession({ cwd: dir.path });
    const mcp = await McpConnection.connect({ name: "calc", transport: "stdio", command: process.execPath, args: [STDIO_FIXTURE] });
    try {
      const tools = mcpTools([mcp], new Set());
      const add = tools.find((t) => t.name === "mcp__calc__add")!;
      const fail = tools.find((t) => t.name === "mcp__calc__fail")!;
      assert.equal(add.readOnly, true);
      assert.equal(fail.readOnly, false);
      assert.match(add.description, /Add two numbers\. \(tool "add" of the MCP server "calc"\)/);
      assert.equal((add.parameters as Record<string, unknown>).$schema, undefined, "providers that refuse $schema don't see it");
      const asked: string[] = [];
      const ctx: ToolContext = {
        root: dir.path,
        allowOutside: false,
        shell,
        files: localFiles,
        permissions: {
          ask: async (kind, request) => {
            asked.push(`${kind}: ${request.title}`);
            return false;
          },
        },
        state: newWorkState(),
        signal: new AbortController().signal,
        callId: "m",
      };
      assert.deepEqual(await add.run({ a: 40, b: 2 }, ctx), { content: "42", isError: false });
      const refused = await fail.run({}, ctx);
      assert.equal(refused.isError, true);
      assert.match(refused.content, /declined/);
      assert.deepEqual(asked, ["command: calc: fail"], "only the tool that isn't read-only asked");
    } finally {
      await mcp.close();
      await shell.dispose();
      dir.cleanup();
    }
  });

  it("describes content that isn't text", () => {
    assert.equal(
      contentText({
        content: [
          { type: "text", text: "a" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
          { type: "resource", resource: { uri: "file:///x.txt", text: "x" } },
          { type: "resource_link", uri: "file:///y", name: "y" },
        ],
      }),
      "a\n[image: image/png, about 3 bytes; this agent doesn't read images]\n[resource file:///x.txt]\nx\n[resource: y file:///y]",
    );
    assert.equal(contentText({ structuredContent: { ok: true } }), '{\n  "ok": true\n}');
    assert.equal(contentText({}), "(no content)");
  });
});
