/**
 * `invincible-agent acp` as a client sees it: the real CLI in a child process, driven over stdio by the ACP SDK's own
 * client, with a scripted model behind it.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { after, before, describe, it } from "node:test";
// The unstable entry, as the agent uses: the same protocol, with MCP servers a client offers over ACP (mcp/message).
import {
  client as acpClient,
  McpOverAcpProvider,
  methods,
  ndJsonStream,
  type ClientContext,
  type McpRequestHandler,
  type RequestPermissionRequest,
  type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { lastToolResult, openAIMessages, startFakeModel, type FakeModel, type RecordedRequest, type Script } from "./helpers/fake-model.ts";
import { png } from "./helpers/images.ts";
import { startHttpMcp, STDIO_FIXTURE } from "./helpers/mcp.ts";
import { CLI, modelArgs, ROOT, tempDir, testEnv } from "./helpers/run.ts";
import { FAKE } from "./helpers/secrets.ts";
import { AUTH_METHODS, promptParts, slashCommand } from "../src/acp.ts";
import { SUMMARY_SYSTEM } from "../src/agent/prompt.ts";
import { resolveConfig } from "../src/config.ts";

interface Harness {
  /** What initialize answered. */
  init: Record<string, unknown>;
  updates: SessionNotification[];
  permissions: RequestPermissionRequest[];
  writes: Map<string, string>;
  stderr: () => string;
  /** The agent's process, to signal it. */
  child: ChildProcess;
  /** The MCP servers the client offers over ACP (`options.mcp`), to name in session/new. */
  mcpServers: unknown[];
}

type Decide = (request: RequestPermissionRequest) => string;

/** Runs `op` against a fresh `invincible-agent acp` process. */
// Sessions are kept in a folder of the tests' own, never in the home directory.
const keptSessions = tempDir();
after(() => keptSessions.cleanup());

async function withAgent(
  model: FakeModel,
  options: {
    args?: string[];
    decide?: Decide;
    clientFs?: boolean;
    buffers?: Map<string, string>;
    env?: Record<string, string>;
    key?: string[];
    /** The models come from INVINCIBLE_AGENT_ROUTES in `env`: no flag names the endpoint. */
    routes?: true;
    /** An MCP server the client offers over the ACP connection ("cad"): its declaration is in `h.mcpServers`. */
    mcp?: McpRequestHandler;
    /** Answers the agent's mcp/message requests in place of the SDK's provider, as a client on another draft would. */
    mcpMessage?: (params: Record<string, unknown>) => unknown;
  },
  op: (agent: ClientContext, h: Harness) => Promise<void>,
): Promise<void> {
  const env = testEnv({ INVINCIBLE_AGENT_SESSIONS: keptSessions.path, ...options.env });
  const child = spawn(process.execPath, [CLI, "acp", ...(options.routes ? [] : modelArgs(model.url, "openai", options.key)), ...(options.args ?? [])], {
    cwd: ROOT,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (d: string) => (stderr += d));
  const h: Harness = { init: {}, updates: [], permissions: [], writes: new Map(), stderr: () => stderr, child, mcpServers: [] };
  const provider = new McpOverAcpProvider();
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
    })
    .onRequest(
      methods.client.mcp.message,
      options.mcpMessage ? ({ params }) => options.mcpMessage!(params as unknown as Record<string, unknown>) as never : provider.handleRequest,
    );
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
      if (options.mcp) h.mcpServers.push(provider.registerServer(agent, { name: "cad", handler: options.mcp }).declaration);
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

  it("reads its key file at each request: a live session sends a changed key without a restart, and a prompt fails, naming the file, while it is gone", async () => {
    const keys = tempDir();
    const file = join(keys.path, "token");
    writeFileSync(file, "first-key-0123456789\n");
    const model = await startFakeModel("openai", [
      { text: "One." },
      { toolCalls: [{ name: "bash", arguments: { command: `cat ${file}` } }] },
      (req) => {
        // Masked as the key read at start would be: the one the file holds now.
        assert.match(lastToolResult(req), /\[secret masked: a key from the environment\]/);
        assert.doesNotMatch(lastToolResult(req), /second-key/);
        return { text: "Two." };
      },
      { text: "Four." },
    ]);
    try {
      await withAgent(model, { key: ["--api-key-file", file] }, async (agent, h) => {
        const session = await agent.request("session/new", { cwd: dir.path, mcpServers: [] });
        const ask = (text: string) => agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text }] });
        assert.equal((await ask("one")).stopReason, "end_turn", h.stderr());
        // The metering proxy restarts and writes its new token to the same file.
        writeFileSync(file, "second-key-0123456789\n");
        assert.equal((await ask("two")).stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        assert.deepEqual(
          model.requests.map((r) => r.headers.authorization),
          ["Bearer first-key-0123456789", "Bearer second-key-0123456789", "Bearer second-key-0123456789"],
        );
        rmSync(file);
        await ask("three");
        assert.equal(model.requests.length, 3, "no request without its key");
        const said = updatesOf(h, "agent_message_chunk")
          .map((u) => (u.content as { text: string }).text)
          .join("");
        assert.ok(said.includes(`[Stopped by an error: The API key file ${file} doesn't exist.`), said);
        const seen = `${JSON.stringify(h.updates)}${h.stderr()}`;
        assert.ok(!seen.includes("-key-0123456789"), "no key shown to the client or in the log");
        // Back in the file: the same session goes on.
        writeFileSync(file, "third-key-0123456789\n");
        assert.equal((await ask("four")).stopReason, "end_turn", h.stderr());
        assert.equal(model.requests.at(-1)!.headers.authorization, "Bearer third-key-0123456789");
      });
    } finally {
      await model.close();
      keys.cleanup();
    }
  });

  it("streams messages, tool calls with diffs, and the plan; edits go through the client's files", async () => {
    const buffers = new Map<string, string>();
    const notes = join(dir.path, "notes.md");
    writeFileSync(notes, "on disk\n");
    buffers.set(notes, "in the editor's buffer\n");
    const script: Script[] = [
      {
        text: "Let me look.",
        toolCalls: [
          { name: "read", arguments: { path: "notes.md" } },
          { name: "plan", arguments: { items: [{ text: "write a.txt", status: "in_progress" }] } },
        ],
      },
      (req) => {
        assert.match(toolResults(req)[0]!, /1\tin the editor's buffer/);
        return {
          toolCalls: [
            { name: "write", arguments: { path: "a.txt", content: "hello\n" } },
            { name: "plan", arguments: { items: [{ text: "write a.txt", status: "completed" }] } },
          ],
        };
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
        assert.ok(
          messages.some((m) => m.role === "assistant" && m.content === "You declined; I stopped."),
          "the earlier turn is still there",
        );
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

  it("in accept-edits mode, runs a command that only reads inside the folder without asking; anything else asks", async () => {
    const work = join(dir.path, "accept-edits");
    mkdirSync(work);
    writeFileSync(join(work, "notes.txt"), "a\nb\n");
    const secret = join(dir.path, "accept-edits-secret.txt");
    writeFileSync(secret, "FAKE-SECRET-not-real\n");
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "ls && grep -n b notes.txt | wc -l" } }] },
      (req) => {
        assert.match(lastToolResult(req), /notes\.txt[\s\S]*\b1\n\[exit code 0\]/, "it ran, unasked");
        return { toolCalls: [{ name: "bash", arguments: { command: "echo hi > made.txt" } }] };
      },
      { toolCalls: [{ name: "bash", arguments: { command: `cat ${secret}` } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "git status" } }] },
      (req) => {
        assert.doesNotMatch(JSON.stringify(req.body), /FAKE-SECRET/, "nothing outside the folder was read unasked");
        return { text: "Done." };
      },
    ]);
    try {
      await withAgent(model, { decide: () => "reject_once" }, async (agent, h) => {
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [], _meta: { mode: "accept-edits" } });
        const result = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Look around." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        assert.deepEqual(
          h.permissions.map((p) => p.toolCall.title),
          ["Run echo hi > made.txt", `Run cat ${secret}`, "Run git status"],
          "a write, a read outside the folder, and git (a repository's config can make it run commands) all ask",
        );
        assert.equal(existsSync(join(work, "made.txt")), false);
      });
    } finally {
      await model.close();
    }
  });

  it("in auto, runs a destructive command in the folder with a line for the record, and asks before one that reaches past it", async () => {
    // Every target here is inside this test's own temporary folder: a wrong decision can't reach anything else.
    const base = join(dir.path, "destructive");
    const work = join(base, "work");
    mkdirSync(join(work, "build"), { recursive: true });
    mkdirSync(join(work, "build2"));
    mkdirSync(join(base, "x"));
    mkdirSync(join(base, "y"));
    writeFileSync(join(work, "build", "out.bin"), "x");
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "rm -r build" } }] },
      (req) => {
        assert.match(lastToolResult(req), /\[exit code 0\]/, "in the folder: it ran, unasked");
        return { toolCalls: [{ name: "bash", arguments: { command: "rm -r ../x" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /declined/);
        return { toolCalls: [{ name: "bash", arguments: { command: "git push --force origin main" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /declined/);
        return { toolCalls: [{ name: "bash", arguments: { command: "rm -r ../y" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /declined/, "the client couldn't answer: refused");
        return { text: "Done." };
      },
      // The second session, in accept-edits: a destructive command in the folder asks there.
      { toolCalls: [{ name: "bash", arguments: { command: "rm -r build2" } }] },
      { text: "Left it." },
    ]);
    try {
      const decisions: (string | Error)[] = ["reject_once", "reject_once", new Error("no one is there to answer"), "reject_once"];
      const decide = (): string => {
        const next = decisions.shift() ?? "reject_once";
        if (next instanceof Error) throw next;
        return next;
      };
      await withAgent(model, { decide }, async (agent, h) => {
        const { sessionId, modes } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        assert.equal(modes?.currentModeId, "auto");
        const result = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Clean up." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        assert.equal(existsSync(join(work, "build")), false, "removed, unasked");
        assert.match(
          updatesOf(h, "agent_thought_chunk")
            .map((u) => (u.content as { text: string }).text)
            .join(""),
          /\[Destructive \(rm -r, in the working folder\): rm -r build\]/,
          "and the record says so",
        );
        assert.deepEqual(
          h.permissions.map((p) => p.toolCall.title),
          [
            "Run rm -r ../x (destructive: rm -r, past the session's folder)",
            "Run git push --force origin main (destructive: git push --force, past the session's folder)",
            "Run rm -r ../y (destructive: rm -r, past the session's folder)",
          ],
        );
        assert.ok(
          h.permissions.every((p) => p.options.map((o) => o.kind).join() === "allow_once,reject_once"),
          "no 'allow all' for these",
        );
        assert.ok(existsSync(join(base, "x")) && existsSync(join(base, "y")), "neither ran");

        const strict = await agent.request("session/new", { cwd: work, mcpServers: [], _meta: { mode: "accept-edits" } });
        assert.equal(
          (await agent.request("session/prompt", { sessionId: strict.sessionId, prompt: [{ type: "text", text: "Clean up." }] })).stopReason,
          "end_turn",
          h.stderr(),
        );
        assert.equal(h.permissions.at(-1)!.toolCall.title, "Run rm -r build2 (destructive: rm -r)", "accept-edits asks for the whole set");
        assert.ok(existsSync(join(work, "build2")));
        if (model.errors.length) throw model.errors[0];
      });
    } finally {
      await model.close();
    }
  });

  it("asks, in auto too and each time, before a command that rewrites or prunes git history", async () => {
    const work = join(dir.path, "history");
    mkdirSync(work, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: work });
    const expire = "git reflog expire --expire=now --all";
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: expire } }] },
      (req) => {
        assert.match(lastToolResult(req), /declined/);
        return { toolCalls: [{ name: "bash", arguments: { command: expire } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /\[exit code 0\]/, "allowed: it ran");
        return { text: "Done." };
      },
    ]);
    try {
      const decisions = ["reject_once", "allow_once"];
      await withAgent(model, { decide: () => decisions.shift() ?? "reject_once" }, async (agent, h) => {
        const { sessionId, modes } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        assert.equal(modes?.currentModeId, "auto");
        const result = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Tidy up." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        const title = `Run ${expire} (destructive: git reflog expire, the repository's history)`;
        assert.deepEqual(
          h.permissions.map((p) => p.toolCall.title),
          [title, title],
        );
        assert.ok(
          h.permissions.every((p) => p.options.map((o) => o.kind).join() === "allow_once,reject_once"),
          "no 'allow all'",
        );
      });
    } finally {
      await model.close();
    }
  });

  it("asks before a commit that would add the API key, in auto too, with no 'allow all', never showing the key", async () => {
    const work = join(dir.path, "secret-commit");
    mkdirSync(work);
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["config", "commit.gpgsign", "false"],
      ["config", "core.hooksPath", ".git/no-hooks"],
    ]) {
      execFileSync("git", args, { cwd: work });
    }
    const key = testEnv().FAKE_KEY!;
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "write", arguments: { path: "client.cfg", content: `key = ${key}\n` } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "git add -A && git commit -qm config" } }] },
      (req) => {
        assert.match(lastToolResult(req), /^Not run: this would commit what looks like a credential:/);
        return { text: "Left it." };
      },
    ]);
    try {
      await withAgent(model, { decide: () => "reject_once" }, async (agent, h) => {
        const { sessionId, modes } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        assert.equal(modes?.currentModeId, "auto");
        const result = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Commit the config." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        assert.deepEqual(
          h.permissions.map((p) => p.toolCall.title),
          ["Run git add -A && git commit -qm config (it would commit what looks like a credential: client.cfg:1, a key from the environment)"],
          "auto asks about this one",
        );
        assert.equal(h.permissions[0]!.options.map((o) => o.kind).join(), "allow_once,reject_once", "no 'allow all'");
        assert.ok(!JSON.stringify(h.permissions).includes(key), "the key isn't in the request");
        assert.equal(execFileSync("git", ["rev-list", "--all", "--count"], { cwd: work, encoding: "utf8" }).trim(), "0", "nothing committed");
        if (model.errors.length) throw model.errors[0];
      });
    } finally {
      await model.close();
    }
  });

  it("in plan mode, only reading runs: edits and commands that change things are refused without a question, until the user switches the mode", async () => {
    const work = join(dir.path, "plan-mode");
    mkdirSync(work);
    writeFileSync(join(work, "notes.md"), "the notes\n");
    const lastUser = (req: RecordedRequest): string =>
      String(
        openAIMessages(req)
          .filter((m) => m.role === "user")
          .at(-1)!.content,
      );
    const model = await startFakeModel("openai", [
      (req) => {
        assert.match(lastUser(req), /^\[Plan mode: only reading runs\.[^\]]*\]\n\nPlan the change\.$/, "the model is told, before the request");
        return {
          toolCalls: [
            { name: "read", arguments: { path: "notes.md" } },
            { name: "bash", arguments: { command: "ls" } },
            { name: "write", arguments: { path: "plan.txt", content: "x\n" } },
            { name: "bash", arguments: { command: "touch made.txt" } },
          ],
        };
      },
      (req) => {
        const [read, ls, write, touch] = toolResults(req);
        assert.match(read!, /the notes/, "a file read runs");
        assert.match(ls!, /notes\.md/, "a command that only reads runs");
        assert.match(write!, /declined/);
        assert.match(touch!, /declined/);
        return { text: "PLAN: write plan.txt with x." };
      },
      (req) => {
        assert.equal(lastUser(req), "Go ahead.", "out of plan mode: no note");
        return { toolCalls: [{ name: "write", arguments: { path: "plan.txt", content: "x\n" } }] };
      },
      { text: "Done." },
    ]);
    try {
      await withAgent(model, {}, async (agent, h) => {
        const { sessionId, modes } = await agent.request("session/new", { cwd: work, mcpServers: [], _meta: { mode: "plan" } });
        assert.equal(modes?.currentModeId, "plan");
        assert.ok(
          modes?.availableModes.some((m) => m.id === "plan" && m.name === "Plan"),
          "offered as a mode",
        );
        const planned = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Plan the change." }] });
        assert.equal(planned.stopReason, "end_turn", h.stderr());
        assert.equal(h.permissions.length, 0, "refused without a question");
        assert.ok(!existsSync(join(work, "plan.txt")) && !existsSync(join(work, "made.txt")), "nothing changed");
        await agent.request("session/set_mode", { sessionId, modeId: "auto" });
        const done = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Go ahead." }] });
        assert.equal(done.stopReason, "end_turn", h.stderr());
        assert.equal(readFileSync(join(work, "plan.txt"), "utf8"), "x\n", "the user switched the mode: the plan is carried out");
        if (model.errors.length) throw model.errors[0];
      });
    } finally {
      await model.close();
    }
  });

  it("starts its sessions in plan mode with --mode plan, and refuses a mode it doesn't know", async () => {
    const model = await startFakeModel("openai", []);
    try {
      await withAgent(model, { args: ["--mode", "plan"] }, async (agent) => {
        const { modes } = await agent.request("session/new", { cwd: dir.path, mcpServers: [] });
        assert.equal(modes?.currentModeId, "plan");
      });
      const bad = spawnSync(process.execPath, [CLI, "acp", "--mode", "sideways", ...modelArgs(model.url)], {
        cwd: ROOT,
        env: testEnv(),
        encoding: "utf8",
        input: "",
      });
      assert.equal(bad.status, 2);
      assert.match(bad.stderr, /--mode must be auto, ask, accept-edits or plan, not "sideways"/);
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
        assert.match(
          String(openAIMessages(req)[0]!.content),
          /# MCP servers[\s\S]*## calc\nUse add for any arithmetic\./,
          "the server's instructions are in the system prompt",
        );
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
        assert.deepEqual(
          toolResults(req).map((r) => r.replace(/\n\n\[turn.*\]$/, "")),
          ["5", "echo: hi", "hello from ACP", "none"],
        );
        return { text: "2 + 3 is 5." };
      },
    ]);
    try {
      await withAgent(model, {}, async (agent, h) => {
        assert.deepEqual((h.init.agentCapabilities as { mcpCapabilities?: unknown }).mcpCapabilities, { http: true, sse: false, acp: false });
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
      assert.ok(
        http.requests.some((r) => r.method === "DELETE"),
        "the HTTP server's session ended with the agent",
      );
    } finally {
      await model.close();
      await http.close();
    }
  });

  it("in T3 Code, its server still reaches the agent: MCP-over-ACP isn't advertised unless asked for, so T3 sends its stdio server", async () => {
    // T3 Code offers its own server over ACP to an agent that advertises mcpCapabilities.acp
    // (packages/provider-acp AcpSessionRuntime's sessionMcpServers), and its mcp/message needs the connectionId of an
    // mcp/connect (effect-acp's MessageMcpRequest): a draft this agent's connect-less binding doesn't speak.
    const model = await startFakeModel("openai", [
      (req) => {
        const tools = (req.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
        assert.ok(tools.includes("mcp__t3-code__add"), tools.join(", "));
        return { toolCalls: [{ name: "mcp__t3-code__add", arguments: { a: 2, b: 3 } }] };
      },
      (req) => {
        assert.match(toolResults(req).join(" "), /5/);
        return { text: "2 + 3 is 5." };
      },
    ]);
    const asked: Record<string, unknown>[] = [];
    const t3 = (params: Record<string, unknown>) => {
      asked.push(params);
      if (typeof params.connectionId !== "string") throw new Error("Invalid params: connectionId is required");
      return { result: {} };
    };
    try {
      await withAgent(model, { mcpMessage: t3 }, async (agent, h) => {
        const acp = (h.init.agentCapabilities as { mcpCapabilities?: { acp?: boolean } }).mcpCapabilities?.acp === true;
        const mcpServers = acp
          ? [{ type: "acp", name: "t3-code", serverId: "t3-code" }]
          : [{ name: "t3-code", command: process.execPath, args: [STDIO_FIXTURE], env: [] }];
        const session = await agent.request("session/new", { cwd: dir.path, mcpServers: mcpServers as never });
        const result = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "What is 2 + 3?" }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        assert.deepEqual(asked, [], "nothing went over MCP-over-ACP");
      });
    } finally {
      await model.close();
    }
  });

  it("leaves out a server offered over ACP unless asked to take them, and says so", async () => {
    const model = await startFakeModel("openai", []);
    const seen: unknown[] = [];
    try {
      await withAgent(model, { mcp: (op) => (seen.push(op.method), { result: { tools: [] } }) }, async (agent, h) => {
        await agent.request("session/new", { cwd: dir.path, mcpServers: h.mcpServers as never });
        assert.deepEqual(seen, [], "nothing was sent to it");
        assert.match(h.stderr(), /MCP server "cad" is offered over the ACP connection, which this agent takes only with --mcp-over-acp/);
      });
    } finally {
      await model.close();
    }
  });

  it("asks a client's server over ACP with the asking session's own id, so the client can refuse another session", async () => {
    const model = await startFakeModel("openai", []);
    const seen: { method: string; sessionId: string | undefined }[] = [];
    let owner: string | undefined;
    try {
      await withAgent(
        model,
        {
          args: ["--mcp-over-acp"],
          mcp: (op) => {
            seen.push({ method: op.method, sessionId: op.sessionId });
            // A client binds its server to the first session that uses it, and refuses any other.
            owner ??= op.sessionId;
            if (op.sessionId !== owner) return { error: { code: -32600, message: "not this session's server" } };
            return { result: { tools: [{ name: "execute", inputSchema: { type: "object" } }] } };
          },
        },
        async (agent, h) => {
          const mine = await agent.request("session/new", { cwd: dir.path, mcpServers: h.mcpServers as never });
          assert.doesNotMatch(h.stderr(), /MCP server "cad" didn't start/, "the session it was offered to has it");
          const other = await agent.request("session/new", { cwd: dir.path, mcpServers: h.mcpServers as never });
          assert.equal(owner, mine.sessionId);
          assert.deepEqual(
            seen.map((s) => s.sessionId),
            [mine.sessionId, other.sessionId],
            "each session asked with its own id, never the other's",
          );
          assert.match(h.stderr(), /MCP server "cad" didn't start: not this session's server/, "the other session left it out");
        },
      );
    } finally {
      await model.close();
    }
  });

  it("uses an MCP server the client offers over the ACP connection (MCP-over-ACP): no handshake, its tools, its results", async () => {
    const seen: Record<string, unknown>[] = [];
    const model = await startFakeModel("openai", [
      (req) => {
        const tools = (req.body.tools as { function: { name: string } }[]).map((t) => t.function.name);
        assert.ok(tools.includes("mcp__cad__execute"), tools.join(", "));
        return { toolCalls: [{ name: "mcp__cad__execute", arguments: { command: "solid.box", params: { length: 10 } } }] };
      },
      (req) => {
        assert.deepEqual(
          toolResults(req).map((r) => r.replace(/\n\n\[turn.*\]$/, "")),
          ["Body1 made"],
        );
        return { text: "Made a box." };
      },
    ]);
    const mcp: McpRequestHandler = (op) => {
      seen.push({ method: op.method, serverId: op.serverId, requestId: op.requestId, sessionId: op.sessionId, params: op.params, version: op.protocolVersion });
      if (op.method === "tools/list") return { result: { tools: [{ name: "execute", description: "Run a CAD command", inputSchema: { type: "object" } }] } };
      if (op.method === "tools/call") return { result: { content: [{ type: "text", text: "Body1 made" }] } };
      return { error: { code: -32601, message: `no ${op.method}` } };
    };
    try {
      await withAgent(model, { mcp, args: ["--mcp-over-acp"] }, async (agent, h) => {
        const caps = (h.init.agentCapabilities as { mcpCapabilities?: Record<string, unknown> }).mcpCapabilities;
        assert.equal(caps?.acp, true, "the agent says it takes MCP over ACP");
        const session = await agent.request("session/new", { cwd: dir.path, mcpServers: h.mcpServers as never });
        const result = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "A box" }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        assert.deepEqual(
          seen.map((p) => p.method),
          ["tools/list", "tools/call"],
          "no initialize: the binding has no handshake",
        );
        for (const p of seen) {
          assert.equal(p.serverId, (h.mcpServers[0] as { serverId: string }).serverId);
          assert.equal(p.sessionId, session.sessionId);
          assert.equal(typeof p.requestId, "string");
        }
        assert.deepEqual((seen[1]!.params as { arguments: unknown }).arguments, { command: "solid.box", params: { length: 10 } });
      });
    } finally {
      await model.close();
    }
  });

  it("keeps a session, and a later agent loads it: the client is shown it again, and the model carries on from it", async () => {
    const sessions = join(dir.path, "kept");
    const work = join(dir.path, "load");
    mkdirSync(work);
    const first = await startFakeModel("openai", [
      { text: "Writing it.", toolCalls: [{ name: "write", arguments: { path: "a.txt", content: "hello\n" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "cat a.txt" } }] },
      { text: "Wrote a.txt." },
    ]);
    let id = "";
    try {
      await withAgent(first, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        assert.equal((h.init.agentCapabilities as { loadSession?: boolean }).loadSession, true);
        id = (await agent.request("session/new", { cwd: work, mcpServers: [], _meta: { mode: "accept-edits" } })).sessionId;
        const result = await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Write a.txt saying hello." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (first.errors.length) throw first.errors[0];
      });
    } finally {
      await first.close();
    }
    assert.equal(statSync(join(sessions, `${id}.json`)).mode & 0o777, 0o600, "the session's file is its owner's only");
    assert.equal(statSync(sessions).mode & 0o777, 0o700);

    const second = await startFakeModel("openai", [
      (req) => {
        const messages = openAIMessages(req);
        assert.deepEqual(
          messages.filter((m) => m.role === "user").map((m) => m.content),
          ["Write a.txt saying hello.", "What did you do?"],
          "the conversation so far, then the new request",
        );
        assert.ok(messages.some((m) => m.role === "assistant" && m.content === "Wrote a.txt."));
        assert.ok(messages.some((m) => m.role === "tool" && /a\.txt/.test(String(m.content))));
        return { text: "I wrote a.txt." };
      },
    ]);
    try {
      await withAgent(second, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        const loaded = await agent.request("session/load", { sessionId: id, cwd: work, mcpServers: [] });
        assert.equal(loaded.modes?.currentModeId, "accept-edits", "the session's mode is kept");
        // Shown again, before the answer: the prompt, the reply, the tool calls and their results, the last reply, and
        // where the usage stands; then the session's commands.
        const replay = h.updates.map((n) => n.update as unknown as Record<string, unknown>);
        assert.deepEqual(
          replay.map((u) => u.sessionUpdate),
          [
            "user_message_chunk",
            "agent_message_chunk",
            "tool_call",
            "tool_call_update",
            "tool_call",
            "tool_call_update",
            "agent_message_chunk",
            "usage_update",
            "available_commands_update",
          ],
        );
        assert.equal(replay[7]!.used, 1050, "the last request's prompt and reply");
        assert.deepEqual(replay[0]!.content, { type: "text", text: "Write a.txt saying hello." });
        assert.deepEqual(replay[1]!.content, { type: "text", text: "Writing it." });
        assert.equal(replay[2]!.title, "Write a.txt");
        assert.equal(replay[3]!.status, "completed");
        assert.match(JSON.stringify(replay[5]!.content), /hello/, "the command's output, as it was shown");
        assert.deepEqual(replay[6]!.content, { type: "text", text: "Wrote a.txt." });
        const result = await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "What did you do?" }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (second.errors.length) throw second.errors[0];
      });
    } finally {
      await second.close();
    }
  });

  it("tells the client the context's size and the session's cost after each model request; a loaded session goes on from its total", async () => {
    const sessions = join(dir.path, "usage");
    const work = join(dir.path, "usage-work");
    mkdirSync(work);
    // USD per million tokens: input 1, output 2, cache reads 0.5.
    const priced = { INVINCIBLE_AGENT_SESSIONS: sessions, INVINCIBLE_AGENT_PRICE: "1,2,0.5" };
    const args = ["--context-window", "200000"];
    const usageOf = (h: Harness) =>
      updatesOf(h, "usage_update").map((u) => ({ used: u.used, size: u.size, cost: u.cost as { amount: number; currency: string } | undefined }));
    const near = (actual: number | undefined, expected: number, what: string): void =>
      assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-12, `${what}: ${actual} is not ${expected}`);
    const first = await startFakeModel("openai", [
      // 1000 tokens in, 400 of them cached, and 100 out: 600 × $1 + 400 × $0.5 + 100 × $2 per million = $0.001.
      { toolCalls: [{ name: "bash", arguments: { command: "true" } }], usage: { input: 1000, output: 100, cached: 400 } },
      { text: "Done.", usage: { input: 3000, output: 50, cached: 1000 } },
      { text: "Still done.", usage: { input: 4000, output: 10, cached: 3000 } },
    ]);
    let id = "";
    try {
      await withAgent(first, { args, env: priced }, async (agent, h) => {
        id = (await agent.request("session/new", { cwd: work, mcpServers: [] })).sessionId;
        assert.equal(
          (await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Run true." }] })).stopReason,
          "end_turn",
          h.stderr(),
        );
        let usage = usageOf(h);
        assert.deepEqual(
          usage.map((u) => [u.used, u.size, u.cost?.currency]),
          [
            [1100, 200000, "USD"],
            [3050, 200000, "USD"],
          ],
          "after each request: its prompt and its reply, in a window of 200000",
        );
        near(usage[0]!.cost?.amount, 0.001, "the first request's cost");
        near(usage[1]!.cost?.amount, 0.0036, "the session's cost so far");
        assert.equal((await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Again." }] })).stopReason, "end_turn", h.stderr());
        usage = usageOf(h);
        assert.equal(usage.length, 3);
        assert.equal(usage[2]!.used, 4010);
        near(usage[2]!.cost?.amount, 0.00612, "the cost goes on across prompts");
        if (first.errors.length) throw first.errors[0];
      });
    } finally {
      await first.close();
    }

    const second = await startFakeModel("openai", [{ text: "Yes.", usage: { input: 5000, output: 20, cached: 4000 } }]);
    try {
      await withAgent(second, { args, env: priced }, async (agent, h) => {
        await agent.request("session/load", { sessionId: id, cwd: work, mcpServers: [] });
        let usage = usageOf(h);
        assert.equal(usage.length, 1, "a loaded session tells its usage once, before the load's answer");
        assert.equal(usage[0]!.used, 4010);
        near(usage[0]!.cost?.amount, 0.00612, "the kept total");
        assert.equal((await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Done?" }] })).stopReason, "end_turn", h.stderr());
        usage = usageOf(h);
        assert.equal(usage.length, 2);
        assert.equal(usage[1]!.used, 5020);
        near(usage[1]!.cost?.amount, 0.00916, "and goes on from it");
        if (second.errors.length) throw second.errors[0];
      });
    } finally {
      await second.close();
    }

    // A model whose price isn't known: the context's size alone.
    const unpriced = await startFakeModel("openai", [{ text: "Hi.", usage: { input: 700, output: 30 } }]);
    try {
      await withAgent(unpriced, { args, env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        const sessionId = (await agent.request("session/new", { cwd: work, mcpServers: [] })).sessionId;
        assert.equal((await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Hi." }] })).stopReason, "end_turn", h.stderr());
        const usage = updatesOf(h, "usage_update");
        assert.equal(usage.length, 1);
        assert.equal(usage[0]!.used, 730);
        assert.equal(usage[0]!.size, 200000);
        assert.equal("cost" in usage[0]!, false, "no cost when the price isn't known");
        if (unpriced.errors.length) throw unpriced.errors[0];
      });
    } finally {
      await unpriced.close();
    }
  });

  it("keeps a session as each tool call starts and ends: killed mid-prompt, it loads from there, and its next prompt says so", async () => {
    const sessions = join(dir.path, "crashed");
    const work = join(dir.path, "crash-work");
    mkdirSync(work);
    const first = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "echo one > one.txt" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "sleep 3" } }] },
      { text: "never reached" },
    ]);
    let id = "";
    let killed = false;
    try {
      await withAgent(first, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        id = (await agent.request("session/new", { cwd: work, mcpServers: [] })).sessionId;
        void agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Write one.txt, then wait." }] }).catch(() => {});
        while (updatesOf(h, "tool_call").length < 2) await new Promise((r) => setTimeout(r, 20));
        await new Promise((r) => setTimeout(r, 300));
        // The agent's own process, by its pid: as an out-of-memory kill or a machine stopping would.
        killed = h.child.kill("SIGKILL");
        await new Promise((r) => h.child.once("exit", r));
      }).catch((error: Error) => {
        // The connection goes with the agent.
        if (!/connection closed/.test(error.message)) throw error;
      });
    } finally {
      await first.close();
    }
    assert.ok(killed);
    assert.equal(JSON.parse(readFileSync(join(sessions, `${id}.json`), "utf8")).running, true, "kept mid-prompt");

    const second = await startFakeModel("openai", [
      (req) => {
        const messages = openAIMessages(req);
        const results = messages.filter((m) => m.role === "tool").map((m) => String(m.content));
        assert.equal(results.length, 2, "the first command's result, and the second's");
        assert.match(results[0]!, /^\(no output\)\n\[exit code 0\]/);
        assert.match(results[1]!, /^\[Interrupted: the agent stopped before this call finished/);
        assert.match(String(messages.at(-1)!.content), /^\[The previous prompt was interrupted: the agent stopped [^\]]*\]\n\nWhat now\?$/);
        return { text: "Checking where it stands." };
      },
    ]);
    try {
      await withAgent(second, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        await agent.request("session/load", { sessionId: id, cwd: work, mcpServers: [] });
        assert.match(
          updatesOf(h, "agent_thought_chunk")
            .map((u) => (u.content as { text: string }).text)
            .join(""),
          /\[This session's last prompt was interrupted/,
          "the client is told",
        );
        assert.equal(
          (await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "What now?" }] })).stopReason,
          "end_turn",
          h.stderr(),
        );
        if (second.errors.length) throw second.errors[0];
      });
    } finally {
      await second.close();
    }
    assert.equal(JSON.parse(readFileSync(join(sessions, `${id}.json`), "utf8")).running, undefined, "a prompt that ended clears it");
    assert.ok(existsSync(join(work, "one.txt")));
  });

  it("resumes a kept session without showing it again, and the model carries on from it; resuming an open one is a no-op", async () => {
    const sessions = join(dir.path, "resumed");
    const work = join(dir.path, "resume");
    const elsewhere = join(dir.path, "resume-elsewhere");
    mkdirSync(work);
    mkdirSync(elsewhere);
    const first = await startFakeModel("openai", [
      { text: "Writing it.", toolCalls: [{ name: "write", arguments: { path: "a.txt", content: "hello\n" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "cat a.txt" } }] },
      { text: "Wrote a.txt." },
    ]);
    let id = "";
    try {
      await withAgent(first, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        const caps = (h.init.agentCapabilities as { sessionCapabilities?: Record<string, unknown> }).sessionCapabilities;
        assert.deepEqual(caps?.resume, {}, "offered where sessions are kept");
        id = (await agent.request("session/new", { cwd: work, mcpServers: [], _meta: { mode: "accept-edits" } })).sessionId;
        assert.equal(
          (await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Write a.txt saying hello." }] })).stopReason,
          "end_turn",
          h.stderr(),
        );
        const shownBefore = h.updates.length;
        const again = await agent.request("session/resume", { sessionId: id, cwd: work, mcpServers: [] });
        assert.equal(again.modes?.currentModeId, "accept-edits", "the open session, as it is");
        assert.equal(h.updates.length, shownBefore, "and nothing shown again");
        if (first.errors.length) throw first.errors[0];
      });
    } finally {
      await first.close();
    }

    const second = await startFakeModel("openai", [
      (req) => {
        const messages = openAIMessages(req);
        assert.deepEqual(
          messages.filter((m) => m.role === "user").map((m) => m.content),
          ["Write a.txt saying hello.", "What did you do?"],
          "the conversation so far, then the new request",
        );
        assert.ok(messages.some((m) => m.role === "assistant" && m.content === "Wrote a.txt."));
        return { text: "I wrote a.txt." };
      },
    ]);
    try {
      await withAgent(second, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        const refused = (sessionId: string, cwd: string): Promise<string> =>
          agent.request("session/resume", { sessionId, cwd, mcpServers: [] }).then(
            () => "resumed",
            (error: Error) => error.message,
          );
        assert.match(await refused(randomUUID(), work), /not found/i);
        assert.match(await refused(id, elsewhere), /Invalid params/i, "only in its own folder");
        const resumed = await agent.request("session/resume", { sessionId: id, cwd: work, mcpServers: [] });
        assert.equal(resumed.modes?.currentModeId, "accept-edits", "the session's mode is kept");
        assert.equal(resumed.configOptions?.[0]?.currentValue, "fake-model", "and its model, as a config option");
        assert.deepEqual(
          h.updates.map((n) => (n.update as unknown as Record<string, unknown>).sessionUpdate),
          ["usage_update", "available_commands_update"],
          "none of the conversation is shown again: only where its usage stands, and the session's commands",
        );
        assert.equal(
          (await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "What did you do?" }] })).stopReason,
          "end_turn",
          h.stderr(),
        );
        if (second.errors.length) throw second.errors[0];
      });
    } finally {
      await second.close();
    }
  });

  it("offers its --models as a config option, switches a session's model between prompts, and keeps the choice", async () => {
    const sessions = join(dir.path, "models");
    const work = join(dir.path, "models-work");
    mkdirSync(work);
    // kimi-k2's window is 256K in the model table; fake-model, unknown, gets 128K.
    const args = ["--models", "fake-model,kimi-k2-test"];
    const seen: string[] = [];
    const first = await startFakeModel("openai", [
      (req) => {
        seen.push(String(req.body.model));
        return { text: "One." };
      },
      (req) => {
        seen.push(String(req.body.model));
        assert.deepEqual(
          openAIMessages(req)
            .filter((m) => m.role === "user")
            .map((m) => m.content),
          ["First.", "Second."],
          "the conversation goes on with the new model",
        );
        return { text: "Two." };
      },
    ]);
    let id = "";
    try {
      await withAgent(first, { args, env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        const created = await agent.request("session/new", { cwd: work, mcpServers: [] });
        id = created.sessionId;
        assert.deepEqual(created.configOptions, [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "fake-model",
            options: [
              { value: "fake-model", name: "fake-model" },
              { value: "kimi-k2-test", name: "kimi-k2-test" },
            ],
          },
        ]);
        assert.equal((await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "First." }] })).stopReason, "end_turn", h.stderr());
        const changed = await agent.request("session/set_config_option", { sessionId: id, configId: "model", value: "kimi-k2-test" });
        assert.equal(changed.configOptions[0]!.currentValue, "kimi-k2-test");
        const refused = (configId: string, value: string): Promise<string> =>
          agent.request("session/set_config_option", { sessionId: id, configId, value }).then(
            () => "set",
            (error: Error) => error.message,
          );
        assert.match(await refused("model", "not-offered"), /Invalid params/, "only one of --models");
        assert.match(await refused("temperature", "1"), /Invalid params/, "only the model is an option");
        assert.equal(
          (await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Second." }] })).stopReason,
          "end_turn",
          h.stderr(),
        );
        assert.deepEqual(
          updatesOf(h, "usage_update").map((u) => u.size),
          [128_000, 256_000],
          "the window follows the model",
        );
        if (first.errors.length) throw first.errors[0];
      });
    } finally {
      await first.close();
    }
    assert.deepEqual(seen, ["fake-model", "kimi-k2-test"], "each prompt went to the session's model");

    const second = await startFakeModel("openai", [
      (req) => {
        seen.push(String(req.body.model));
        return { text: "Three." };
      },
    ]);
    try {
      await withAgent(second, { args, env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        const loaded = await agent.request("session/load", { sessionId: id, cwd: work, mcpServers: [] });
        assert.equal(loaded.configOptions?.[0]?.currentValue, "kimi-k2-test", "the choice is kept with the session");
        assert.equal((await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "Third." }] })).stopReason, "end_turn", h.stderr());
        if (second.errors.length) throw second.errors[0];
      });
    } finally {
      await second.close();
    }
    assert.equal(seen[2], "kimi-k2-test", "a later agent goes on with it");
  });

  it("offers a list of models with a key each, and smart routing over them; a model the user picked is the only one used", async () => {
    const work = join(dir.path, "routes-work");
    mkdirSync(work);
    const asked = (req: RecordedRequest): string => String(openAIMessages(req).at(-1)?.content);
    const first = await startFakeModel("openai", [{ text: "One." }, { status: 401 }, { status: 401 }]);
    const second = await startFakeModel("openai", [{ text: "A plan." }, { text: "Two." }]);
    // The windows are the model table's: 256K for kimi-k2, 200K for glm-4.6.
    const routes = [
      { model: "kimi-k2-test", baseUrl: first.url, keyEnv: "KEY_A", name: "First", price: "1,2" },
      { model: "glm-4.6-test", baseUrl: second.url, keyEnv: "KEY_B", name: "Second", price: "10,20" },
    ];
    const env = { KEY_A: "placeholder-key-of-the-first", KEY_B: "placeholder-key-of-the-second", INVINCIBLE_AGENT_ROUTES: JSON.stringify(routes) };
    try {
      let id = "";
      await withAgent(first, { env, routes: true }, async (agent, h) => {
        const created = await agent.request("session/new", { cwd: work, mcpServers: [] });
        id = created.sessionId;
        const option = created.configOptions?.[0] as { currentValue: string; options: { value: string; name: string; description?: string }[] };
        assert.equal(option.currentValue, "auto");
        assert.deepEqual(
          option.options.map(({ value, name, description }) => [value, name, value === "auto" ? "" : description]),
          [
            ["auto", "Smart routing", ""],
            ["kimi-k2-test", "kimi-k2-test", "First"],
            ["glm-4.6-test", "glm-4.6-test", "Second"],
          ],
        );
        const costs: unknown[] = [];
        const prompt = async (text: string) => {
          const reply = await agent.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text }] });
          costs.push(reply._meta?.["invincible-agent/costUsd"]);
          return reply.stopReason;
        };
        const said = (): string =>
          updatesOf(h, "agent_thought_chunk")
            .map((u) => (u.content as { text: string }).text)
            .join("");
        assert.equal(await prompt("First."), "end_turn", h.stderr());
        assert.match(said(), /\[Smart routing: on kimi-k2-test \(First\)\.\]/);
        await agent.request("session/set_mode", { sessionId: id, modeId: "plan" });
        await prompt("Plan it.");
        assert.match(asked(second.requests[0]!), /Plan it\.$/, "the strongest plans");
        await agent.request("session/set_mode", { sessionId: id, modeId: "auto" });
        await prompt("Second.");
        assert.match(said(), /kimi-k2-test \(First\) refused its key \(HTTP 401\)\. Going on with glm-4\.6-test \(Second\)\./);
        assert.deepEqual(
          updatesOf(h, "usage_update").map((u) => [u.size, (u._meta as Record<string, { model: string }>)["invincible-agent/request"]!.model]),
          [
            [256_000, "kimi-k2-test"],
            [200_000, "glm-4.6-test"],
            [200_000, "glm-4.6-test"],
          ],
          "the window and the model are those of the one that answered",
        );
        const spent = updatesOf(h, "usage_update").map((u) => (u.cost as { amount: number }).amount);
        assert.deepEqual(
          costs.map((cost) => (cost as number).toFixed(9)),
          spent.map((total, i) => (total - (spent[i - 1] ?? 0)).toFixed(9)),
          "each reply says what its prompt cost, at the price of the model that answered",
        );
        const chosen = await agent.request("session/set_config_option", { sessionId: id, configId: "model", value: "kimi-k2-test" });
        assert.equal(chosen.configOptions[0]!.currentValue, "kimi-k2-test");
        await prompt("Third.");
        assert.deepEqual([first.requests.length, second.requests.length], [3, 2], "a picked model fails rather than hand over to another");
        assert.equal(costs.at(-1), undefined, "a client prices a picked model itself");
        const text = updatesOf(h, "agent_message_chunk").map((u) => (u.content as { text: string }).text);
        assert.match(text.at(-1)!, /Stopped by an error: HTTP 401/);
      });
      await withAgent(first, { env, routes: true }, async (agent) => {
        const loaded = await agent.request("session/load", { sessionId: id, cwd: work, mcpServers: [] });
        assert.equal(loaded.configOptions?.[0]?.currentValue, "kimi-k2-test", "the choice is kept with the session");
      });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("gives each model request's tokens and cost in usage_update's _meta, and keeps them with the session, so its cost can be checked", async () => {
    const sessions = join(dir.path, "usage-meta");
    const work = join(dir.path, "usage-meta-work");
    mkdirSync(work);
    // USD per million tokens: input 1, output 2, cache reads 0.5.
    const priced = { INVINCIBLE_AGENT_SESSIONS: sessions, INVINCIBLE_AGENT_PRICE: "1,2,0.5" };
    const near = (actual: number | undefined, expected: number, what: string): void =>
      assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-12, `${what}: ${actual} is not ${expected}`);
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "true" } }], usage: { input: 1000, output: 100, cached: 400 } },
      { text: "Done.", usage: { input: 3000, output: 50, cached: 1000 } },
    ]);
    try {
      await withAgent(model, { env: priced }, async (agent, h) => {
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        assert.equal((await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Run true." }] })).stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        type Request = {
          model: string;
          at: string;
          input_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens: number;
          output_tokens: number;
          reasoning_tokens: number;
          cost_usd: number | null;
        };
        const tokens = (r: Request): number[] => [r.input_tokens, r.cache_read_tokens, r.cache_write_tokens, r.output_tokens, r.reasoning_tokens];
        const metas = updatesOf(h, "usage_update").map((u) => (u._meta as Record<string, Request> | undefined)?.["invincible-agent/request"]);
        assert.ok(metas.every(Boolean), "every usage_update says which request it follows");
        assert.deepEqual(
          metas.map((m) => tokens(m!)),
          [
            [600, 400, 0, 100, 0],
            [2000, 1000, 0, 50, 0],
          ],
          "input not cached, cache reads, cache writes, output, reasoning: as the endpoint counted them",
        );
        near(metas[0]!.cost_usd!, 0.001, "the first request's cost");
        near(metas[1]!.cost_usd!, 0.0026, "the second request's own cost, not the total");
        assert.ok(
          metas.every((m) => m!.model === "fake-model" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(m!.at)),
          "with the model that answered it, and when",
        );
        // Kept with the session, so a claimed total can be recomputed from the tokens at the price.
        const kept = JSON.parse(readFileSync(join(sessions, `${sessionId}.json`), "utf8")) as { usage: { costUsd: number; requests: Request[] } };
        assert.deepEqual(
          kept.usage.requests.map(tokens),
          metas.map((m) => tokens(m!)),
        );
        const recomputed = kept.usage.requests.reduce((sum, r) => sum + (r.input_tokens * 1 + r.cache_read_tokens * 0.5 + r.output_tokens * 2) / 1e6, 0);
        near(kept.usage.costUsd, recomputed, "the kept total, recomputed from the kept tokens");
      });
    } finally {
      await model.close();
    }

    // Across a switch of model, each request is recomputed at its own model's price: the model table's, USD per million
    // tokens (neither has peak hours): kimi-k2 input 0.6, output 2.5, cache reads 0.15; glm-4.6 0.6, 2.2, 0.11.
    const prices: Record<string, [number, number, number]> = { "kimi-k2-test": [0.6, 2.5, 0.15], "glm-4.6-test": [0.6, 2.2, 0.11] };
    const switched = await startFakeModel("openai", [
      { text: "One.", usage: { input: 2000, output: 100, cached: 0 } },
      { text: "Two.", usage: { input: 2500, output: 80, cached: 2000 } },
    ]);
    try {
      const args = ["--model", "kimi-k2-test", "--models", "kimi-k2-test,glm-4.6-test"];
      await withAgent(switched, { args, env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent, h) => {
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        assert.equal((await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "First." }] })).stopReason, "end_turn", h.stderr());
        await agent.request("session/set_config_option", { sessionId, configId: "model", value: "glm-4.6-test" });
        assert.equal((await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Second." }] })).stopReason, "end_turn", h.stderr());
        if (switched.errors.length) throw switched.errors[0];
        type Request = { model: string; input_tokens: number; cache_read_tokens: number; output_tokens: number };
        const kept = JSON.parse(readFileSync(join(sessions, `${sessionId}.json`), "utf8")) as { usage: { costUsd: number; requests: Request[] } };
        assert.deepEqual(
          kept.usage.requests.map((r) => r.model),
          ["kimi-k2-test", "glm-4.6-test"],
        );
        const recomputed = kept.usage.requests.reduce((sum, r) => {
          const [input, output, cached] = prices[r.model]!;
          return sum + (r.input_tokens * input + r.cache_read_tokens * cached + r.output_tokens * output) / 1e6;
        }, 0);
        near(kept.usage.costUsd, recomputed, "the total, recomputed request by request at each one's model's price");
      });
    } finally {
      await switched.close();
    }
  });

  it("answers each prompt with the tokens its own model requests used, as ACP's usage; with none when a request's weren't given", async () => {
    const work = join(dir.path, "turn-usage-work");
    mkdirSync(work);
    // USD per million tokens: input 1, output 2, cache reads 0.5.
    const priced = { INVINCIBLE_AGENT_PRICE: "1,2,0.5" };
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "true" } }], usage: { input: 1000, output: 100, cached: 400, reasoning: 30 } },
      { text: "Done.", usage: { input: 3000, output: 50, cached: 1000 } },
      { text: "Again.", usage: { input: 4000, output: 10, cached: 3000 } },
      { text: "Uncounted.", usage: null },
    ]);
    try {
      await withAgent(model, { env: priced }, async (agent, h) => {
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        const ask = async (text: string) => (await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })) as Record<string, unknown>;
        type Usage = { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number };
        const atPrice = (u: Usage): number =>
          ((u.inputTokens - u.cachedReadTokens - u.cachedWriteTokens) * 1 + u.cachedReadTokens * 0.5 + u.outputTokens * 2) / 1e6;
        const spent = (): number => (updatesOf(h, "usage_update").at(-1)?.cost as { amount: number } | undefined)?.amount ?? 0;
        const near = (actual: number, expected: number, what: string): void =>
          assert.ok(Math.abs(actual - expected) < 1e-12, `${what}: ${actual} is not ${expected}`);

        const first = await ask("Run true.");
        assert.deepEqual(
          first,
          {
            stopReason: "end_turn",
            usage: { totalTokens: 4150, inputTokens: 4000, outputTokens: 150, thoughtTokens: 30, cachedReadTokens: 1400, cachedWriteTokens: 0 },
          },
          `input counts its cache reads and writes, output its reasoning, over both requests\n${h.stderr()}`,
        );
        near(atPrice(first.usage as Usage), spent(), "at the session's price, the turn's tokens cost what the session has");
        const before = spent();
        const second = await ask("Again.");
        assert.deepEqual(
          second,
          {
            stopReason: "end_turn",
            usage: { totalTokens: 4010, inputTokens: 4000, outputTokens: 10, thoughtTokens: 0, cachedReadTokens: 3000, cachedWriteTokens: 0 },
          },
          "the turn's own, not the session's",
        );
        near(atPrice(second.usage as Usage), spent() - before, "and what its cost grew by");
        assert.deepEqual(await ask("Once more."), { stopReason: "end_turn" }, "a request whose usage wasn't given leaves the turn's unknown, not short");
        if (model.errors.length) throw model.errors[0];
      });
    } finally {
      await model.close();
    }

    // An endpoint that reports writing to its cache (Anthropic's): the writes count in input too.
    const writer = await startFakeModel("anthropic", [{ text: "Cached.", usage: { input: 200, output: 20, cached: 300, written: 500 } }]);
    try {
      await withAgent(writer, { args: ["--provider", "anthropic"] }, async (agent, h) => {
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        assert.deepEqual(
          await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Cache it." }] }),
          {
            stopReason: "end_turn",
            usage: { totalTokens: 1020, inputTokens: 1000, outputTokens: 20, thoughtTokens: 0, cachedReadTokens: 300, cachedWriteTokens: 500 },
          },
          h.stderr(),
        );
        if (writer.errors.length) throw writer.errors[0];
      });
    } finally {
      await writer.close();
    }
  });

  it("holds a spend ceiling per session, set in _meta or by --max-budget-usd: a prompt stops before a request that could cross it, and a later one can raise it", async () => {
    const work = join(dir.path, "acp-budget");
    mkdirSync(work);
    // Input next to free and output $2 per million tokens, with replies of at most 100 tokens: a request's worst case is
    // $0.0002, and each request here costs $0.0001 (the fake model's 50 tokens out).
    const env = { INVINCIBLE_AGENT_PRICE: "0.000001,2" };
    const loop = { toolCalls: [{ name: "bash", arguments: { command: "true" } }] };
    const said = (h: Harness, from: number): string =>
      updatesOf(h, "agent_message_chunk")
        .slice(from)
        .map((u) => (u.content as { text: string }).text)
        .join("");
    const model = await startFakeModel("openai", [loop, loop, loop, { text: "Done." }]);
    try {
      await withAgent(model, { args: ["--max-output-tokens", "100"], env }, async (agent, h) => {
        const caps = h.init.agentCapabilities as { _meta?: unknown };
        assert.deepEqual(caps._meta, { "invincible-agent/maxBudgetUsd": true }, "initialize says the agent holds a ceiling, with or without a default");
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [], _meta: { "invincible-agent/maxBudgetUsd": 0.00045 } });
        const first = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Loop." }] });
        assert.equal(first.stopReason, "max_turn_requests");
        assert.equal(model.requests.length, 3, "$0.0003 spent: a fourth could pass $0.00045");
        assert.match(said(h, 0), /\[Stopped: the next model request could take this session past its spend ceiling \(\$0\.00045\); it has cost \$0\.0003\.\]$/);
        const budgets = updatesOf(h, "usage_update").map(
          (u) => (u._meta as Record<string, { maxBudgetUsd: number; spentUsd: number }>)["invincible-agent/budget"]!,
        );
        assert.equal(budgets.length, 3, "after each model request");
        assert.ok(budgets.every((b) => b.maxBudgetUsd === 0.00045));
        assert.ok(Math.abs(budgets.at(-1)!.spentUsd - 0.0003) < 1e-8, `spent ${budgets.at(-1)!.spentUsd}`);

        // A summary could cost more than the $0.00015 left: /compact is refused, and nothing is asked of the model.
        const shown = updatesOf(h, "agent_message_chunk").length;
        assert.equal((await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "/compact" }] })).stopReason, "end_turn");
        assert.equal(
          said(h, shown),
          "Couldn't compact the conversation, which is as it was: the summary could cost up to $0.0002, more than the $0.00015 left under the spend ceiling",
        );

        // A later prompt raises the ceiling in its _meta, and the session goes on.
        const second = await agent.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "Go on." }],
          _meta: { "invincible-agent/maxBudgetUsd": 1 },
        });
        assert.equal(second.stopReason, "end_turn", h.stderr());
        assert.equal(model.requests.length, 4);
        const refused = await agent
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Again." }], _meta: { "invincible-agent/maxBudgetUsd": -1 } })
          .then(
            () => "ran",
            (error: Error) => error.message,
          );
        assert.match(refused, /Invalid params/, "a ceiling that isn't a number above 0");
        if (model.errors.length) throw model.errors[0];
      });
    } finally {
      await model.close();
    }

    // No ceiling from the client: --max-budget-usd is each session's.
    const fallback = await startFakeModel("openai", [loop, loop]);
    try {
      await withAgent(fallback, { args: ["--max-output-tokens", "100", "--max-budget-usd", "0.00025"], env }, async (agent, h) => {
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        assert.equal(
          (await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Loop." }] })).stopReason,
          "max_turn_requests",
          h.stderr(),
        );
        assert.equal(fallback.requests.length, 1, "$0.0001 spent: a second could pass $0.00025");
      });
    } finally {
      await fallback.close();
    }
  });

  it("masks credentials in what tools return by default, before the model, the client or the kept session sees them", async () => {
    const work = join(dir.path, "acp-secrets");
    mkdirSync(work);
    writeFileSync(join(work, "config.env"), `GITHUB_TOKEN=${FAKE.github}\n`);
    for (const setting of [undefined, "off"] as const) {
      const masked = setting === undefined;
      const model = await startFakeModel("openai", [
        { toolCalls: [{ name: "read", arguments: { path: "config.env" } }] },
        (req) => {
          if (masked) assert.match(lastToolResult(req), /GITHUB_TOKEN=\[secret masked: GitHub token\]/);
          assert.equal(lastToolResult(req).includes(FAKE.github), !masked, "what the model is shown");
          // (A model shown the mask couldn't name the value; this script can, to make a diff that holds it.)
          return {
            toolCalls: [
              { name: "edit", arguments: { path: "config.env", old_string: `GITHUB_TOKEN=${FAKE.github}`, new_string: "GITHUB_TOKEN=${GITHUB_TOKEN}" } },
            ],
          };
        },
        { text: "Done." },
      ]);
      try {
        await withAgent(model, { env: setting ? { INVINCIBLE_AGENT_MASK_SECRETS: setting } : {} }, async (agent, h) => {
          const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
          assert.equal(
            (await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Read config.env." }] })).stopReason,
            "end_turn",
            h.stderr(),
          );
          if (model.errors.length) throw model.errors[0];
          const results = JSON.stringify(updatesOf(h, "tool_call_update"));
          assert.equal(results.includes(FAKE.github), !masked, "what the client is shown: the results, and the edit's diff");
          if (masked) assert.match(results, /"oldText":"GITHUB_TOKEN=\[secret masked: GitHub token\]\\n"/);
          const kept = (JSON.parse(readFileSync(join(keptSessions.path, `${sessionId}.json`), "utf8")) as { updates: { sessionUpdate: string }[] }).updates;
          assert.equal(JSON.stringify(kept.filter((u) => u.sessionUpdate === "tool_call_update")).includes(FAKE.github), !masked, "what the session keeps");
          writeFileSync(join(work, "config.env"), `GITHUB_TOKEN=${FAKE.github}\n`);
        });
      } finally {
        await model.close();
      }
    }
  });

  it("refuses an attached image too large on its base64 length, before decoding it", () => {
    // Not base64 at all: decoded, it would be nothing at all, and the note would say it isn't an image.
    const huge = "!".repeat(5_100_000);
    const { text, images } = promptParts(
      [
        { type: "text", text: "Look." },
        { type: "image", mimeType: "image/png", data: huge },
      ],
      true,
    );
    assert.deepEqual(images, []);
    assert.equal(text, "Look.\n\n[An image was attached that can't be shown: it is about 3,825,000 bytes, more than the 3,750,000 an image may be.]");
  });

  it("shows a model that takes images those attached to a prompt, and the read tool's; says why one can't be shown", async () => {
    const work = join(dir.path, "images");
    mkdirSync(work);
    writeFileSync(join(work, "shot.png"), png(3, 2));
    const picture = png(2, 2).toString("base64");
    const notAnImage = Buffer.from("not an image at all").toString("base64");
    type Part = { type: string; text?: string; image_url?: { url: string } };
    const model = await startFakeModel("openai", [
      (req) => {
        const parts = openAIMessages(req).find((m) => m.role === "user")!.content as unknown as Part[];
        assert.ok(Array.isArray(parts), "the request is sent as parts");
        assert.deepEqual(
          parts.map((p) => p.type),
          ["image_url", "text"],
          "the image first, then the text",
        );
        assert.equal(parts[0]!.image_url!.url, `data:image/png;base64,${picture}`);
        assert.match(parts[1]!.text!, /^What's in it\?/);
        assert.match(parts[1]!.text!, /\[An image was attached that can't be shown: it isn't a PNG, JPEG, GIF or WebP image \(image\/png\)\.\]/);
        return { toolCalls: [{ name: "read", arguments: { path: "shot.png" } }] };
      },
      (req) => {
        const parts = openAIMessages(req).find((m) => m.role === "tool")!.content as unknown as Part[];
        assert.ok(Array.isArray(parts) && parts.some((p) => p.type === "image_url"), "the read tool shows image files in ACP too");
        return { text: "A small picture, and a screenshot." };
      },
      (req) => {
        const user = openAIMessages(req)
          .filter((m) => m.role === "user")
          .at(-1)!;
        assert.equal(user.content, "Look.\n\n[An image was attached; this agent can't see images.]", "a model not shown images gets a note, as before");
        return { text: "I can't see it." };
      },
    ]);
    try {
      await withAgent(model, { env: { INVINCIBLE_AGENT_IMAGES: "on" } }, async (agent, h) => {
        assert.equal(
          (h.init.agentCapabilities as { promptCapabilities?: { image?: boolean } }).promptCapabilities?.image,
          true,
          "offered where the model takes images",
        );
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        const result = await agent.request("session/prompt", {
          sessionId,
          prompt: [
            { type: "text", text: "What's in it?" },
            { type: "image", mimeType: "image/png", data: picture },
            { type: "image", mimeType: "image/png", data: notAnImage },
          ],
        });
        assert.equal(result.stopReason, "end_turn", h.stderr());
      });
      await withAgent(model, { env: { INVINCIBLE_AGENT_IMAGES: "off" } }, async (agent, h) => {
        assert.equal((h.init.agentCapabilities as { promptCapabilities?: { image?: boolean } }).promptCapabilities?.image, false);
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        const result = await agent.request("session/prompt", {
          sessionId,
          prompt: [
            { type: "text", text: "Look." },
            { type: "image", mimeType: "image/png", data: picture },
          ],
        });
        assert.equal(result.stopReason, "end_turn", h.stderr());
      });
      if (model.errors.length) throw model.errors[0];
    } finally {
      await model.close();
    }
  });

  it("takes a prompt for a slash command only when its first text starts with one of the commands' names", () => {
    const text = (t: string) => [{ type: "text" as const, text: t }];
    assert.deepEqual(slashCommand(text("/compact")), { name: "compact", input: "" });
    assert.deepEqual(slashCommand(text("  /Review  the last\ncommit ")), { name: "review", input: "the last\ncommit" });
    assert.deepEqual(slashCommand([...text("/init"), { type: "resource_link", uri: "file:///a.md", name: "a.md" }]), { name: "init", input: "" });
    for (const other of ["/reviews", "/review/x", "/usr/bin/env is missing", "please /review", "/ review", ""])
      assert.equal(slashCommand(text(other)), null, other);
    assert.equal(slashCommand([{ type: "resource_link", uri: "file:///a.md", name: "a.md" }, ...text("/review")]), null, "only at the prompt's start");
  });

  it("offers /compact, /init and /review: /init and /review ask the model in full, /compact summarizes the conversation", async () => {
    const work = join(dir.path, "commands");
    mkdirSync(work);
    const userText = (req: RecordedRequest): string[] =>
      openAIMessages(req)
        .filter((m) => m.role === "user")
        .map((m) => String(m.content));
    const model = await startFakeModel("openai", [
      (req) => {
        const [request] = userText(req);
        assert.match(request!, /^Review /, "the review's request, written out");
        assert.match(request!, /the last commit/, "with what the user said to review");
        assert.match(request!, /Don't change any files/);
        return { text: "One bug, in a.ts." };
      },
      (req) => {
        assert.equal(userText(req).at(-1), "/initialize the database", "not one of the commands: sent as it is");
        return { text: "Initialized." };
      },
      // The first /compact: its summary fails, on the cached prefix and then in a summarizer's request.
      { status: 400, body: JSON.stringify({ error: { message: "summary refused (fake)" } }) },
      { status: 400, body: JSON.stringify({ error: { message: "summary refused (fake)" } }) },
      (req) => {
        // The second, on the cached prefix: the conversation before the last reply as it was sent, then the ask.
        assert.ok(Array.isArray(req.body.tools) && req.body.tools.length > 0, "the tools, as every request of the conversation has them");
        const messages = openAIMessages(req);
        assert.notEqual(messages[0]!.content, SUMMARY_SYSTEM, "the conversation's own system prompt");
        const users = userText(req);
        assert.match(users[0]!, /^Review /);
        assert.equal(users[1], "/initialize the database");
        assert.ok(
          messages.some((m) => m.role === "assistant" && m.content === "One bug, in a.ts."),
          "what came before the last reply is summarized",
        );
        assert.ok(!messages.some((m) => m.content === "Initialized."), "the last reply isn't: it is kept");
        assert.match(users.at(-1)!, /^The conversation so far is about to be compacted[\s\S]*keep the file names/, "and the summary keeps what the user asked");
        return { text: "SUMMARY: a review found one bug, in a.ts.", usage: { input: 90_000, output: 100 } };
      },
      (req) => {
        const messages = openAIMessages(req).filter((m) => m.role !== "system");
        assert.deepEqual(
          messages.map((m) => m.role),
          ["user", "assistant", "user"],
          "the summary, the last reply, and the new request: the roles still alternate",
        );
        assert.match(String(messages[0]!.content), /^\[The conversation so far was compacted at the user's request\.\][\s\S]*SUMMARY: a review found one bug/);
        assert.equal(messages[1]!.content, "Initialized.");
        assert.equal(messages[2]!.content, "What next?");
        return { text: "Fix the bug." };
      },
    ]);
    try {
      await withAgent(model, {}, async (agent, h) => {
        const { sessionId } = await agent.request("session/new", { cwd: work, mcpServers: [] });
        // Offered once the client has the session's id: just after the answer.
        for (const until = Date.now() + 5000; !updatesOf(h, "available_commands_update").length && Date.now() < until; )
          await new Promise((r) => setTimeout(r, 20));
        const offered = h.updates.filter((n) => n.update.sessionUpdate === "available_commands_update");
        assert.equal(offered.length, 1, "offered once");
        assert.equal(offered[0]!.sessionId, sessionId);
        const commands = (offered[0]!.update as { availableCommands: { name: string; description: string; input?: { hint: string } | null }[] })
          .availableCommands;
        assert.deepEqual(
          commands.map((c) => c.name),
          ["compact", "init", "review"],
        );
        assert.ok(
          commands.every((c) => c.description.length > 20 && (c.input?.hint.length ?? 0) > 5),
          "each one described, and its input hinted",
        );
        const prompt = async (text: string): Promise<string> => {
          const shown = updatesOf(h, "agent_message_chunk").length;
          const result = await agent.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
          assert.equal(result.stopReason, "end_turn", h.stderr());
          return updatesOf(h, "agent_message_chunk")
            .slice(shown)
            .map((u) => (u.content as { text: string }).text)
            .join("");
        };
        assert.match(await prompt("/compact"), /^Nothing to compact yet/);
        assert.equal(model.requests.length, 0, "and the model isn't asked");
        assert.equal(await prompt("/review the last commit"), "One bug, in a.ts.");
        assert.equal(await prompt("/initialize the database"), "Initialized.");
        assert.match(await prompt("/compact"), /^Couldn't compact the conversation, which is as it was: .*summary refused \(fake\)/);
        const usageBefore = updatesOf(h, "usage_update").length;
        assert.match(
          await prompt("  /compact keep the file names"),
          /^Compacted: 3 earlier messages are summarized/,
          "the same three: the failed one changed nothing",
        );
        const usage = updatesOf(h, "usage_update").slice(usageBefore);
        assert.equal(usage.length, 2, "the summary's request, then the context as it is now");
        assert.equal(usage[0]!.used, 90_100);
        assert.equal(
          (usage[0]!._meta as Record<string, { input_tokens: number }>)["invincible-agent/request"]!.input_tokens,
          90_000,
          "the summary's request, priced and reported as any other",
        );
        assert.ok(!usage[1]!._meta && Number(usage[1]!.used) > 0 && Number(usage[1]!.used) < 90_100, `the compacted context: ${usage[1]!.used}`);
        assert.equal(await prompt("What next?"), "Fix the bug.");
        if (model.errors.length) throw model.errors[0];
      });
    } finally {
      await model.close();
    }
  });

  it("loads only a kept session that isn't open, in its own folder; keeps none when told not to", async () => {
    const sessions = join(dir.path, "refusals");
    const elsewhere = join(dir.path, "elsewhere");
    mkdirSync(elsewhere);
    const model = await startFakeModel("openai", []);
    const load = (agent: ClientContext, sessionId: string, cwd = dir.path): Promise<string> =>
      agent.request("session/load", { sessionId, cwd, mcpServers: [] }).then(
        () => "loaded",
        (error: Error & { data?: unknown }) => `${error.message} ${JSON.stringify(error.data ?? null)}`,
      );
    try {
      let id = "";
      await withAgent(model, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent) => {
        id = (await agent.request("session/new", { cwd: dir.path, mcpServers: [] })).sessionId;
        assert.match(await load(agent, id), /already open/);
        assert.match(await load(agent, randomUUID()), /not found/i);
        assert.match(await load(agent, "../../../etc/passwd"), /not found/i, "an id that isn't one never names a file");
      });
      await withAgent(model, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async (agent) => {
        assert.match(await load(agent, id, elsewhere), /was in /, "a session loads only in its own folder");
        assert.equal(await load(agent, id), "loaded", "kept since it was created, though it never got a prompt");
      });
      await withAgent(model, { env: { INVINCIBLE_AGENT_SESSIONS: "off" } }, async (agent, h) => {
        assert.equal((h.init.agentCapabilities as { loadSession?: boolean }).loadSession, false);
        await agent.request("session/new", { cwd: dir.path, mcpServers: [] });
        assert.match(await load(agent, id), /not found/i);
      });
    } finally {
      await model.close();
    }
  });

  it("lists kept sessions, the latest first and by folder, and deletes them, open or not", async () => {
    const sessions = join(dir.path, "listed");
    const [a, b] = [join(dir.path, "list-a"), join(dir.path, "list-b")];
    mkdirSync(a);
    mkdirSync(b);
    const model = await startFakeModel("openai", [{ text: "Done one." }, { text: "Done two." }]);
    const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 20));
    const env = { INVINCIBLE_AGENT_SESSIONS: sessions };
    try {
      let [first, second, third] = ["", "", ""];
      await withAgent(model, { env }, async (agent, h) => {
        assert.deepEqual((h.init.agentCapabilities as { sessionCapabilities?: unknown }).sessionCapabilities, { close: {}, list: {}, delete: {}, resume: {} });
        first = (await agent.request("session/new", { cwd: a, mcpServers: [] })).sessionId;
        await agent.request("session/prompt", { sessionId: first, prompt: [{ type: "text", text: "First   task,\nin two lines" }] });
        await pause();
        second = (await agent.request("session/new", { cwd: b, mcpServers: [] })).sessionId;
        await pause();
        third = (await agent.request("session/new", { cwd: a, mcpServers: [] })).sessionId;
        await agent.request("session/prompt", { sessionId: third, prompt: [{ type: "text", text: "Second task" }] });
        const all = await agent.request("session/list", {});
        assert.deepEqual(
          all.sessions.map((x) => [x.sessionId, x.cwd, x.title ?? null]),
          [
            [third, a, "Second task"],
            [second, b, null],
            [first, a, "First task, in two lines"],
          ],
        );
        assert.ok(all.sessions.every((x) => !Number.isNaN(Date.parse(x.updatedAt ?? ""))));
        assert.equal(all.nextCursor ?? null, null, "one page");
        assert.deepEqual(
          (await agent.request("session/list", { cwd: a })).sessions.map((x) => x.sessionId),
          [third, first],
        );
        // An open session: closed, its file gone, and not written again.
        await agent.request("session/delete", { sessionId: third });
        assert.equal(existsSync(join(sessions, `${third}.json`)), false);
        await assert.rejects(agent.request("session/prompt", { sessionId: third, prompt: [{ type: "text", text: "Still there?" }] }), /not found/i);
        // Deleting what isn't there is no error for the client.
        await agent.request("session/delete", { sessionId: randomUUID() });
      });
      assert.equal(existsSync(join(sessions, `${third}.json`)), false, "not written again when the agent ended");
      await withAgent(model, { env }, async (agent) => {
        await agent.request("session/delete", { sessionId: first });
        assert.deepEqual(
          (await agent.request("session/list", {})).sessions.map((x) => x.sessionId),
          [second],
        );
      });
      await withAgent(model, { env: { INVINCIBLE_AGENT_SESSIONS: "off" } }, async (agent, h) => {
        assert.deepEqual((h.init.agentCapabilities as { sessionCapabilities?: unknown }).sessionCapabilities, { close: {} });
        await assert.rejects(agent.request("session/list", {}), /not found/i);
      });
    } finally {
      await model.close();
    }
  });

  it("removes the sessions not used in 30 days when it starts, and tightens their folder to 0700", async () => {
    const sessions = join(dir.path, "aged");
    mkdirSync(sessions);
    chmodSync(sessions, 0o755);
    const [old, recent] = [randomUUID(), randomUUID()];
    for (const id of [old, recent]) writeFileSync(join(sessions, `${id}.json`), "{}", { mode: 0o600 });
    const daysAgo = (days: number): number => (Date.now() - days * 86_400_000) / 1000;
    utimesSync(join(sessions, `${old}.json`), daysAgo(31), daysAgo(31));
    const model = await startFakeModel("openai", []);
    try {
      await withAgent(model, { env: { INVINCIBLE_AGENT_SESSIONS: sessions } }, async () => {});
      assert.deepEqual(readdirSync(sessions), [`${recent}.json`]);
      assert.equal(statSync(sessions).mode & 0o777, 0o700);
      utimesSync(join(sessions, `${recent}.json`), daysAgo(400), daysAgo(400));
      await withAgent(model, { env: { INVINCIBLE_AGENT_SESSIONS: sessions, INVINCIBLE_AGENT_SESSIONS_KEEP_DAYS: "0" } }, async () => {});
      assert.deepEqual(readdirSync(sessions), [`${recent}.json`], "0 keeps them all");
    } finally {
      await model.close();
    }
  });

  it("gives a command's output in its raw output too, where Wrangler's command cards read it; other tools' stays bare", async () => {
    const work = join(dir.path, "raw-output");
    mkdirSync(work);
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "echo raw-output-check" } }] },
      { toolCalls: [{ name: "write", arguments: { path: "b.txt", content: "b\n" } }] },
      { text: "Done." },
    ]);
    try {
      await withAgent(model, {}, async (agent, h) => {
        const session = await agent.request("session/new", { cwd: work, mcpServers: [] });
        const result = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Echo, then write b.txt." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        const kinds = new Map(updatesOf(h, "tool_call").map((c) => [c.toolCallId, c.kind]));
        const results = updatesOf(h, "tool_call_update");
        const command = results.find((u) => kinds.get(u.toolCallId) === "execute");
        const edit = results.find((u) => kinds.get(u.toolCallId) === "edit");
        assert.ok(command && edit, JSON.stringify(results));
        const raw = command.rawOutput as { output?: string; exit_code?: number; is_error: boolean };
        assert.match(raw.output ?? "", /raw-output-check/, "the command's output, as the model was given it");
        assert.equal(raw.exit_code, 0);
        assert.equal(raw.is_error, false);
        assert.deepEqual(edit.rawOutput, { is_error: false }, "an edit's result is its diff and text, not raw output");
      });
    } finally {
      await model.close();
    }
  });

  it("shows the client a diff for each file a patch changes", async () => {
    const work = join(dir.path, "patched");
    mkdirSync(work);
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "apply_patch", arguments: { input: "*** Begin Patch\n*** Add File: one.txt\n+1\n*** Add File: two.txt\n+2\n*** End Patch" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "cat one.txt two.txt" } }] },
      { text: "Added both." },
    ]);
    try {
      await withAgent(model, {}, async (agent, h) => {
        const session = await agent.request("session/new", { cwd: work, mcpServers: [] });
        const result = await agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "Add one.txt and two.txt." }] });
        assert.equal(result.stopReason, "end_turn", h.stderr());
        if (model.errors.length) throw model.errors[0];
        const call = updatesOf(h, "tool_call").find((u) => u.title === "Patch one.txt, two.txt")!;
        assert.ok(
          call,
          updatesOf(h, "tool_call")
            .map((u) => u.title)
            .join(" | "),
        );
        const done = updatesOf(h, "tool_call_update").find((u) => u.toolCallId === call.toolCallId)!;
        const diffs = (done.content as { type: string; path?: string; newText?: string }[]).filter((c) => c.type === "diff");
        assert.deepEqual(
          diffs.map((d) => [d.path, d.newText]),
          [
            [join(work, "one.txt"), "1\n"],
            [join(work, "two.txt"), "2\n"],
          ],
        );
      });
    } finally {
      await model.close();
    }
  });

  // Told to stop (SIGTERM), alone and as an editor closing it does: the signal and the client gone at once.
  for (const [what, stubborn, closeInput] of [
    ["when it is told to stop (SIGTERM), what their MCP servers started included", false, false],
    ["when told to stop as the client goes, waiting for the stop's last step (a child that ignores SIGTERM)", true, true],
  ] as const) {
    it(`stops its sessions ${what}`, async () => {
      const log = join(dir.path, `stopped-mcp-${stubborn ? "stubborn" : "plain"}.log`);
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const pidsFromLog = (): number[] => [...readFileSync(log, "utf8").matchAll(/^(?:server|child) (\d+)$/gm)].map((m) => Number(m[1]));
      const model = await startFakeModel("openai", []);
      let pids: number[] = [];
      let exited: Promise<{ code: number | null; signal: string | null }> | undefined;
      try {
        try {
          await withAgent(model, {}, async (agent, h) => {
            await agent.request("session/new", {
              cwd: dir.path,
              mcpServers: [
                {
                  name: "calc",
                  command: process.execPath,
                  args: [STDIO_FIXTURE],
                  env: [
                    { name: "MCP_FIXTURE_CHILD", value: stubborn ? "stubborn" : "1" },
                    { name: "MCP_FIXTURE_LOG", value: log },
                  ],
                },
              ],
            });
            pids = pidsFromLog();
            assert.equal(pids.length, 2, "the MCP server and the child it started");
            assert.ok(pids.every(alive));
            exited = new Promise((r) => h.child.once("exit", (code, signal) => r({ code, signal })));
            h.child.kill("SIGTERM");
            if (closeInput) h.child.stdin!.end();
            await exited;
          });
        } catch (error) {
          // The agent ends the connection as it exits: what was asked of it.
          if (!exited || !/ACP connection closed/.test(String((error as Error)?.message))) throw error;
        }
        const outcome = await Promise.race([exited!, new Promise<"slow">((r) => setTimeout(() => r("slow"), 8000).unref())]);
        for (let waited = 0; pids.some(alive) && waited < 3000; waited += 50) await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(
          { outcome, outlived: pids.filter(alive) },
          { outcome: { code: 0, signal: null }, outlived: [] },
          "it stopped its sessions, MCP servers and what they started included, then exited",
        );
      } finally {
        for (const pid of pids) if (alive(pid)) process.kill(pid, "SIGKILL");
        await model.close();
      }
    });
  }

  it("cancels a running prompt, killing its command", async () => {
    const work = join(dir.path, "cancel");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "sleep 30 && touch late-marker" } }] },
      { text: "unused" },
    ]);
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

/**
 * Requests to `invincible-agent acp` as raw JSON-RPC lines, and its answers as sent, in order: what a client that decodes
 * nothing sees, such as the ACP registry's check or a client's credentials form.
 */
async function rawAcp(env: Record<string, string>, requests: { method: string; params: unknown }[]): Promise<Record<string, unknown>[]> {
  const child = spawn(process.execPath, [CLI, "acp"], {
    cwd: ROOT,
    env: testEnv({ INVINCIBLE_AGENT_SESSIONS: keptSessions.path, ...env }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const answers = new Promise<Record<string, unknown>[]>((resolve, reject) => {
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      out += d;
      const replies = out
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((m) => "result" in m || "error" in m);
      if (replies.length >= requests.length) resolve(replies);
    });
    void exited.then((code) => reject(new Error(`the agent exited (${code}) before answering: ${err}`)));
  });
  requests.forEach((r, i) => void child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: r.method, params: r.params })}\n`));
  try {
    return await answers;
  } finally {
    child.stdin.end();
    await exited;
  }
}

describe("ACP sign-in", () => {
  const init = { method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } };
  const signIn = (methodId: string) => ({ method: "authenticate", params: { methodId } });
  const claude = { INVINCIBLE_AGENT_MODEL: "claude-opus-5-5" };
  const errorOf = (reply: Record<string, unknown> | undefined) => reply?.error as { code: number; message: string; data?: { missing?: string[] } } | undefined;

  it("advertises the variables it reads as env_var methods, and an agent method, as sent", async () => {
    const [reply] = await rawAcp(claude, [init]);
    const methods = (reply!.result as { authMethods: Record<string, unknown>[] }).authMethods;
    const envVar = methods.filter((m) => m.type === "env_var");
    assert.deepEqual(Object.fromEntries(envVar.map((m) => [m.id, (m.vars as { name: string }[]).map((v) => v.name)])), {
      deepseek: ["INVINCIBLE_AGENT_BASE_URL", "DEEPSEEK_API_KEY"],
      anthropic: ["ANTHROPIC_API_KEY"],
      gemini: ["INVINCIBLE_AGENT_BASE_URL", "GEMINI_API_KEY"],
      "openai-compatible": ["INVINCIBLE_AGENT_BASE_URL", "INVINCIBLE_AGENT_API_KEY"],
    });
    // The ACP registry lists an agent only with an agent or terminal method; its check takes a method's type, else agent.
    assert.deepEqual(
      methods.filter((m) => (m.type ?? "agent") === "agent").map((m) => m.id),
      ["environment"],
    );
    for (const m of methods) assert.ok(typeof m.id === "string" && m.id.length <= 128 && typeof m.name === "string" && m.name !== "", JSON.stringify(m));
    // Each method's variables alone give the agent its key: it names none it doesn't read.
    const examples: Record<string, { model: string; url?: string }> = {
      deepseek: { model: "deepseek-flash", url: "https://api.deepseek.com" },
      anthropic: { model: "claude-opus-5-5" },
      gemini: { model: "models/gemini-4-neon", url: "https://generativelanguage.googleapis.com/v1beta/openai" },
      "openai-compatible": { model: "some-model", url: "https://llm.example/v1" },
    };
    for (const m of envVar) {
      const example = examples[String(m.id)]!;
      const env = Object.fromEntries(
        (m.vars as { name: string }[]).map((v) => [v.name, v.name === "INVINCIBLE_AGENT_BASE_URL" ? example.url! : "key-0123456789"]),
      );
      const config = resolveConfig({ model: example.model }, env);
      assert.equal(config.apiKey, "key-0123456789", String(m.id));
      assert.deepEqual(config.warnings, [], String(m.id));
    }
  });

  it("signs in to nothing: authenticate checks what the agent reads is set, and names what is missing", async () => {
    const without = await rawAcp(claude, [init, signIn("environment"), signIn("gemini"), signIn("nonesuch")]);
    const environment = errorOf(without[1]);
    assert.equal(without[1]?.result, undefined, "no key: no success");
    assert.equal(environment?.code, -32000);
    assert.match(environment?.message ?? "", /no sign-in/);
    assert.deepEqual(environment?.data?.missing, ["ANTHROPIC_API_KEY"], "the key for its endpoint");
    assert.deepEqual(errorOf(without[2])?.data?.missing, ["INVINCIBLE_AGENT_BASE_URL", "GEMINI_API_KEY"], "that method's variables");
    assert.equal(errorOf(without[3])?.code, -32602, "an unknown method");
    const withKey = await rawAcp({ ...claude, ANTHROPIC_API_KEY: "ak-test-0123456789" }, [
      init,
      signIn("environment"),
      signIn("anthropic"),
      signIn("deepseek"),
    ]);
    assert.deepEqual(withKey[1]?.result, {});
    assert.deepEqual(withKey[2]?.result, {});
    assert.deepEqual(errorOf(withKey[3])?.data?.missing, ["INVINCIBLE_AGENT_BASE_URL", "DEEPSEEK_API_KEY"]);
    assert.doesNotMatch(JSON.stringify(withKey), /ak-test-0123456789/, "never the key itself");
    const local = await rawAcp({ INVINCIBLE_AGENT_MODEL: "m", INVINCIBLE_AGENT_BASE_URL: "http://localhost:9/v1" }, [init, signIn("environment")]);
    assert.deepEqual(local[1]?.result, {}, "a local server needs no key");
  });

  it("counts a readable, non-empty key file as the key, and names INVINCIBLE_AGENT_API_KEY_FILE while it isn't", async () => {
    const keys = tempDir();
    const file = join(keys.path, "token");
    // A server on this machine needs no key, but one given a key file sends what the file holds, so the file counts.
    const env = { INVINCIBLE_AGENT_MODEL: "m", INVINCIBLE_AGENT_BASE_URL: "http://localhost:9/v1", INVINCIBLE_AGENT_API_KEY_FILE: file };
    try {
      const gone = await rawAcp(env, [init, signIn("environment"), signIn("openai-compatible")]);
      for (const reply of gone.slice(1)) {
        assert.deepEqual(errorOf(reply)?.data?.missing, ["INVINCIBLE_AGENT_API_KEY_FILE"], JSON.stringify(reply));
        assert.match(errorOf(reply)?.message ?? "", new RegExp(`The API key file ${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} doesn't exist`));
      }
      writeFileSync(file, "  \n");
      assert.deepEqual(errorOf((await rawAcp(env, [init, signIn("environment")]))[1])?.data?.missing, ["INVINCIBLE_AGENT_API_KEY_FILE"], "an empty file");
      writeFileSync(file, "file-key-0123456789\n");
      const ready = await rawAcp(env, [init, signIn("environment"), signIn("openai-compatible")]);
      assert.deepEqual(ready[1]?.result, {}, JSON.stringify(ready[1]));
      assert.deepEqual(ready[2]?.result, {}, "a method's key variable isn't asked for: the file gives the key");
      assert.doesNotMatch(JSON.stringify([...gone, ...ready]), /file-key-0123456789/, "never the key itself");
    } finally {
      keys.cleanup();
    }
  });

  const newSession = { method: "session/new", params: { cwd: ROOT, mcpServers: [] } };

  it("answers initialize with no model set, as the ACP registry starts it, and names the model when a session needs one", async () => {
    const replies = await rawAcp({}, [
      init,
      newSession,
      { method: "session/load", params: { sessionId: "none", cwd: ROOT, mcpServers: [] } },
      signIn("environment"),
      signIn("anthropic"),
    ]);
    const methods = (replies[0]!.result as { authMethods: { id: string }[] }).authMethods.map((m) => m.id);
    assert.ok(methods.includes("environment"), "an agent method, for the registry");
    const session = errorOf(replies[1]);
    assert.equal(session?.code, -32000);
    assert.deepEqual(session?.data?.missing, ["INVINCIBLE_AGENT_MODEL"]);
    assert.match(session?.message ?? "", /Set INVINCIBLE_AGENT_MODEL there/);
    assert.deepEqual(errorOf(replies[2])?.data?.missing, ["INVINCIBLE_AGENT_MODEL"], "session/load too");
    assert.deepEqual(errorOf(replies[3])?.data?.missing, ["INVINCIBLE_AGENT_MODEL"], "authenticate reports it");
    assert.deepEqual(errorOf(replies[4])?.data?.missing, ["INVINCIBLE_AGENT_MODEL", "ANTHROPIC_API_KEY"]);
  });

  it("names the base URL when the model needs one and only that is missing", async () => {
    const replies = await rawAcp({ INVINCIBLE_AGENT_MODEL: "deepseek-flash" }, [init, newSession]);
    assert.deepEqual(errorOf(replies[1])?.data?.missing, ["INVINCIBLE_AGENT_BASE_URL"]);
  });

  it("is listed in the README, each method with its variables, for people outside a client that shows them", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const section = readme.slice(readme.indexOf("**Sign-in:**"), readme.indexOf("**Models:**"));
    assert.ok(section.length > 0, "a Sign-in part before Models in the ACP section");
    for (const m of AUTH_METHODS) {
      const row = section.split("\n").find((l) => l.startsWith(`| \`${m.id}\``) || l.startsWith(`- \`${m.id}\``));
      assert.ok(row, `${m.id} is listed`);
      if (m.type === "env_var") for (const v of m.vars) assert.ok(row!.includes(`\`${v.name}\``), `${m.id}: ${v.name}`);
    }
    assert.match(section, /INVINCIBLE_AGENT_MODEL/);
  });

  it("still exits 2 on a setting that is wrong rather than missing", async () => {
    await assert.rejects(rawAcp({ INVINCIBLE_AGENT_IMAGES: "maybe" }, [init]), /exited \(2\)/);
  });
});
