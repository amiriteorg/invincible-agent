/**
 * The MCP client against a stdio server (a fixture process) and a Streamable HTTP server (in this test), and MCP
 * tools as the agent's own.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { McpConnection } from "../src/mcp/client.ts";
import { contentText, mcpToolName, mcpTools } from "../src/mcp/tools.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type ToolContext } from "../src/tools/types.ts";
import { startHttpMcp, STDIO_FIXTURE } from "./helpers/mcp.ts";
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
      assert.ok(server.requests.every((r) => r.headers.authorization === "Bearer test-token"), "the client's headers go on every request");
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

  it("says which server didn't start, and why", async () => {
    await assert.rejects(
      McpConnection.connect({ name: "broken", transport: "stdio", command: "/no/such/mcp-server" }),
      /MCP server "broken" didn't start: could not run \/no\/such\/mcp-server/,
    );
    await assert.rejects(McpConnection.connect({ name: "nobody", transport: "http", url: "http://127.0.0.1:9/mcp" }), /MCP server "nobody" didn't start: could not reach/);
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
