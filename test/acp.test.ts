/**
 * `invincible-agent acp` as a client sees it: the real CLI in a child process, driven over stdio by the ACP SDK's own
 * client, with a scripted model behind it.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { after, before, describe, it } from "node:test";
import { client as acpClient, ndJsonStream, type ClientContext, type RequestPermissionRequest, type SessionNotification } from "@agentclientprotocol/sdk";
import { lastToolResult, openAIMessages, startFakeModel, type FakeModel, type RecordedRequest, type Script } from "./helpers/fake-model.ts";
import { startHttpMcp, STDIO_FIXTURE } from "./helpers/mcp.ts";
import { CLI, modelArgs, ROOT, tempDir, testEnv } from "./helpers/run.ts";

interface Harness {
  /** What initialize answered. */
  init: Record<string, unknown>;
  updates: SessionNotification[];
  permissions: RequestPermissionRequest[];
  writes: Map<string, string>;
  stderr: () => string;
}

type Decide = (request: RequestPermissionRequest) => string;

/** Runs `op` against a fresh `invincible-agent acp` process. */
async function withAgent(
  model: FakeModel,
  options: { args?: string[]; decide?: Decide; clientFs?: boolean; buffers?: Map<string, string> },
  op: (agent: ClientContext, h: Harness) => Promise<void>,
): Promise<void> {
  const child = spawn(process.execPath, [CLI, "acp", ...modelArgs(model.url), ...(options.args ?? [])], { cwd: ROOT, env: testEnv(), stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => (stderr += d));
  const h: Harness = { init: {}, updates: [], permissions: [], writes: new Map(), stderr: () => stderr };
  const stream = ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
  const app = acpClient({ name: "test-client" })
    .onNotification("session/update", ({ params }) => {
      h.updates.push(params);
    })
    .onRequest("session/request_permission", ({ params }) => {
      h.permissions.push(params);
      return { outcome: { outcome: "selected", optionId: options.decide ? options.decide(params) : "allow_once" } };
    })
    .onRequest("fs/read_text_file", ({ params }) => ({ content: options.buffers?.get(params.path) ?? readFileSync(params.path, "utf8") }))
    .onRequest("fs/write_text_file", ({ params }) => {
      h.writes.set(params.path, params.content);
      return {};
    });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  try {
    await app.connectWith(stream, async (agent) => {
      const init = await agent.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: options.clientFs ? { fs: { readTextFile: true, writeTextFile: true } } : {},
      });
      assert.equal(init.protocolVersion, 1);
      assert.equal(init.agentInfo?.name, "invincible-agent");
      h.init = init as unknown as Record<string, unknown>;
      await op(agent, h);
    });
  } finally {
    // The agent ends when its stdin does.
    child.stdin.end();
    const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 5000).unref())]);
    assert.notEqual(code, "timeout", "the agent exits when the client goes");
    if (code === "timeout") child.kill("SIGKILL");
  }
}

const toolResults = (req: RecordedRequest): string[] =>
  openAIMessages(req)
    .filter((m) => m.role === "tool")
    .map((m) => String(m.content));

const updatesOf = (h: Harness, kind: string): Record<string, unknown>[] =>
  h.updates.map((n) => n.update as unknown as Record<string, unknown>).filter((u) => u.sessionUpdate === kind);

describe("ACP", () => {
  let dir: ReturnType<typeof tempDir>;
  before(() => {
    dir = tempDir();
  });
  after(() => dir.cleanup());

  it("streams messages, tool calls with diffs, and the plan; edits go through the client's files", async () => {
    const buffers = new Map<string, string>();
    const notes = join(dir.path, "notes.md");
    writeFileSync(notes, "on disk\n");
    buffers.set(notes, "in the editor's buffer\n");
    const script: Script[] = [
      { text: "Let me look.", toolCalls: [{ name: "read", arguments: { path: "notes.md" } }, { name: "plan", arguments: { items: [{ text: "write a.txt", status: "in_progress" }] } }] },
      (req) => {
        assert.match(toolResults(req)[0]!, /1\tin the editor's buffer/);
        return { toolCalls: [{ name: "write", arguments: { path: "a.txt", content: "hello\n" } }, { name: "plan", arguments: { items: [{ text: "write a.txt", status: "completed" }] } }] };
      },
      { text: "Wrote a.txt." },
    ];
    const model = await startFakeModel("openai", script);
    try {
      await withAgent(model, { clientFs: true, buffers }, async (agent, h) => {
        const session = await agent.request("session/new", { cwd: dir.path, mcpServers: [] });
        assert.equal(session.modes?.currentModeId, "auto");
        const result = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Write a.txt saying hello." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        const text = updatesOf(h, "agent_message_chunk")
          .map((u) => (u.content as { text: string }).text)
          .join("");
        assert.match(text, /Let me look\./);
        assert.match(text, /Wrote a\.txt\./);
        const calls = updatesOf(h, "tool_call");
        assert.deepEqual(
          calls.map((c) => [c.title, c.kind]),
          [
            ["Read notes.md", "read"],
            ["Update the plan", "think"],
            ["Write a.txt", "edit"],
            ["Update the plan", "think"],
          ],
        );
        const write = updatesOf(h, "tool_call_update").find((u) => u.toolCallId === calls[2]!.toolCallId)!;
        assert.equal(write.status, "completed");
        const diff = (write.content as { type: string; path?: string; newText?: string }[]).find((c) => c.type === "diff")!;
        assert.equal(diff.path, join(dir.path, "a.txt"));
        assert.equal(diff.newText, "hello\n");
        const plans = updatesOf(h, "plan");
        assert.deepEqual(plans.at(-1)!.entries, [{ content: "write a.txt", priority: "medium", status: "completed" }]);
        // The write went to the client, not the disk.
        assert.equal(h.writes.get(join(dir.path, "a.txt")), "hello\n");
        assert.equal(existsSync(join(dir.path, "a.txt")), false);
        assert.equal(h.permissions.length, 0, "auto mode asks nothing");
      });
    } finally {
      await model.close();
    }
  });

  it("asks permission in ask mode, honors a rejection, remembers 'always', and keeps the conversation across prompts", async () => {
    const work = join(dir.path, "ask");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "touch rejected-marker" } }] },
      (req) => {
        assert.match(lastToolResult(req), /declined/);
        return { text: "You declined; I stopped." };
      },
      // Second prompt, same session.
      (req) => {
        const messages = req.body.messages as { role: string; content: string }[];
        assert.ok(messages.some((m) => m.role === "user" && /Write two files/.test(m.content)));
        assert.ok(messages.some((m) => m.role === "assistant" && m.content === "You declined; I stopped."), "the earlier turn is still there");
        return { toolCalls: [{ name: "write", arguments: { path: "one.txt", content: "1\n" } }] };
      },
      { toolCalls: [{ name: "write", arguments: { path: "two.txt", content: "2\n" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "cat one.txt two.txt" } }] },
      { text: "Both written." },
    ]);
    try {
      const decisions = ["reject_once", "allow_always", "allow_once"];
      await withAgent(model, { decide: () => decisions.shift() ?? "reject_once" }, async (agent, h) => {
        const session = await agent.request("session/new", { cwd: work, mcpServers: [], _meta: { mode: "ask" } });
        assert.equal(session.modes?.currentModeId, "ask");
        const first = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Touch a marker." }] });
        assert.equal(first.stopReason, "end_turn", h.stderr());
        assert.equal(existsSync(join(work, "rejected-marker")), false, "the rejected command didn't run");
        assert.equal(h.permissions.length, 1);
        const asked = h.permissions[0]!;
        assert.match(String(asked.toolCall.title), /Run touch rejected-marker/);
        assert.deepEqual(
          asked.options.map((o) => o.kind),
          ["allow_once", "allow_always", "reject_once"],
        );
        const second = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Write two files." }] });
        assert.equal(second.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        assert.equal(readFileSync(join(work, "one.txt"), "utf8"), "1\n");
        assert.equal(readFileSync(join(work, "two.txt"), "utf8"), "2\n");
        // one.txt: asked (allow_always for edits); two.txt: not asked; the command: asked (allow_once).
        assert.equal(h.permissions.length, 3);
        assert.match(String(h.permissions[1]!.toolCall.title), /Write one\.txt/);
        assert.match(String(h.permissions[2]!.toolCall.title), /Run cat/);
      });
    } finally {
      await model.close();
    }
  });

  it("connects the session's MCP servers and gives the model their tools, saying which it couldn't use", async () => {
    const http = await startHttpMcp();
    const model = await startFakeModel("openai", [
      (req) => {
        const tools = (req.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
        for (const name of ["mcp__calc__add", "mcp__calc__keys", "mcp__remote__echo"]) assert.ok(tools.includes(name), `${name} is offered`);
        assert.match(String(openAIMessages(req)[0]!.content), /# MCP servers[^]*## calc\nUse add for any arithmetic\./, "the server's instructions are in the system prompt");
        return {
          toolCalls: [
            { name: "mcp__calc__add", arguments: { a: 2, b: 3 } },
            { name: "mcp__remote__echo", arguments: { text: "hi" } },
            { name: "mcp__calc__greet", arguments: {} },
            { name: "mcp__calc__keys", arguments: {} },
          ],
        };
      },
      (req) => {
        assert.deepEqual(toolResults(req).map((r) => r.replace(/\n\n\[turn.*\]$/, "")), ["5", "echo: hi", "hello from ACP", "none"]);
        return { text: "2 + 3 is 5." };
      },
    ]);
    try {
      await withAgent(model, {}, async (agent, h) => {
        assert.deepEqual((h.init.agentCapabilities as { mcpCapabilities?: unknown }).mcpCapabilities, { http: true, sse: false });
        const session = await agent.request("session/new", {
          cwd: dir.path,
          mcpServers: [
            { name: "calc", command: process.execPath, args: [STDIO_FIXTURE], env: [{ name: "FIXTURE_GREETING", value: "hello from ACP" }] },
            { type: "http", name: "remote", url: http.url, headers: [{ name: "authorization", value: "Bearer test-token" }] },
            { type: "sse", name: "legacy", url: "http://127.0.0.1:9/sse", headers: [] },
            { name: "broken", command: "/no/such/mcp-server", args: [], env: [] },
          ],
        });
        const result = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "What is 2 + 3?" }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        const thoughts = updatesOf(h, "agent_thought_chunk")
          .map((u) => (u.content as { text: string }).text)
          .join("");
        assert.match(thoughts, /MCP server "legacy" uses the SSE transport/);
        assert.match(thoughts, /MCP server "broken" didn't start/);
        const titles = updatesOf(h, "tool_call").map((u) => u.title);
        assert.ok(titles.includes('calc: add {"a":2,"b":3}'), titles.join(" | "));
        assert.ok(http.requests.some((r) => r.headers.authorization === "Bearer test-token"));
      });
      assert.ok(http.requests.some((r) => r.method === "DELETE"), "the HTTP server's session ended with the agent");
    } finally {
      await model.close();
      await http.close();
    }
  });

  it("cancels a running prompt, killing its command", async () => {
    const work = join(dir.path, "cancel");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [{ toolCalls: [{ name: "bash", arguments: { command: "sleep 30 && touch late-marker" } }] }, { text: "unused" }]);
    try {
      await withAgent(model, {}, async (agent, h) => {
        const session = await agent.request("session/new", { cwd: work, mcpServers: [] });
        const started = Date.now();
        const prompt = agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Sleep." }] });
        while (!updatesOf(h, "tool_call").length) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 200));
        await agent.notify("session/cancel", { sessionId: session.sessionId });
        const result = await prompt;
        assert.equal(result.stopReason, "cancelled");
        assert.ok(Date.now() - started < 10_000, "cancelled promptly");
        const update = updatesOf(h, "tool_call_update")[0]!;
        assert.equal(update.status, "failed");
        assert.equal(existsSync(join(work, "late-marker")), false);
      });
    } finally {
      await model.close();
    }
  });
});
