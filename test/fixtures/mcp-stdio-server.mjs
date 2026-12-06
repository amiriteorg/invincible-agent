// A small MCP server over stdio, for tests: tools on two pages, a ping of its own after initialization, an error
// result, a slow call to cancel, and a tool that says which of the agent's keys it can see. MCP_FIXTURE_LOG names a
// file it records calls, cancellations and the ping's answer in.
//
// Misbehaving on request: MCP_FIXTURE_CHILD starts a child process of its own (as a server run through npx or a shell
// is several processes; "stubborn", one that ignores SIGTERM), its pid and the server's logged; MCP_FIXTURE_FLOOD=<n>
// answers initialize with n bytes that never end their line; and an unlisted tool, "exit", makes it exit on its own.
// MCP_FIXTURE_SPLIT=<n> sends instructions of n "é"s, in pieces.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (line) => {
  if (process.env.MCP_FIXTURE_LOG) appendFileSync(process.env.MCP_FIXTURE_LOG, `${line}\n`);
};
if (process.env.MCP_FIXTURE_CHILD) {
  log(`server ${process.pid}`);
  // "stubborn": a child that ignores SIGTERM, so only a stop's KILL ends it.
  const child = process.env.MCP_FIXTURE_CHILD === "stubborn" ? spawn("sh", ["-c", "trap '' TERM; exec sleep 60"], { stdio: "ignore" }) : spawn("sleep", ["60"], { stdio: "ignore" });
  log(`child ${child.pid}`);
}
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const result = (id, text) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });

const tools = [
  {
    name: "add",
    description: "Add two numbers.",
    inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
    annotations: { readOnlyHint: true },
  },
  { name: "greet", description: "Say the greeting the client configured.", inputSchema: { type: "object", properties: {} } },
  { name: "fail", description: "Always fails.", inputSchema: { type: "object", properties: {} } },
  { name: "slow", description: "Takes half a minute.", inputSchema: { type: "object", properties: {} } },
  { name: "keys", description: "Which of the agent's keys this server can see.", inputSchema: { type: "object", properties: {} } },
];
const slow = new Map();

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize" && process.env.MCP_FIXTURE_FLOOD) {
    process.stdout.write("x".repeat(Number(process.env.MCP_FIXTURE_FLOOD)));
  } else if (m.method === "initialize") {
    const split = Number(process.env.MCP_FIXTURE_SPLIT ?? 0);
    const reply = {
      jsonrpc: "2.0",
      id: m.id,
      result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" }, instructions: split ? "é".repeat(split) : "Use add for any arithmetic." },
    };
    if (split) {
      // In two pieces, cut inside a character, the second a moment later.
      const bytes = Buffer.from(`${JSON.stringify(reply)}\n`);
      const cut = bytes.indexOf(0xc3, bytes.length >> 1) + 1;
      process.stdout.write(bytes.subarray(0, cut));
      setTimeout(() => process.stdout.write(bytes.subarray(cut)), 50);
    } else send(reply);
  } else if (m.method === "notifications/initialized") {
    // A request of the server's own: the client must answer it.
    send({ jsonrpc: "2.0", id: "ping-1", method: "ping" });
  } else if (m.id === "ping-1" && m.result) {
    log("ping answered");
  } else if (m.method === "tools/list") {
    const page = m.params?.cursor === "2" ? { tools: tools.slice(2) } : { tools: tools.slice(0, 2), nextCursor: "2" };
    send({ jsonrpc: "2.0", id: m.id, result: page });
  } else if (m.method === "tools/call") {
    log(`call ${m.params.name} ${JSON.stringify(m.params.arguments ?? {})}`);
    const name = m.params.name;
    if (name === "add") result(m.id, String(m.params.arguments.a + m.params.arguments.b));
    else if (name === "greet") result(m.id, process.env.FIXTURE_GREETING ?? "(no greeting)");
    else if (name === "fail") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "it broke" }], isError: true } });
    else if (name === "slow") slow.set(m.id, setTimeout(() => result(m.id, "finally"), 30_000));
    else if (name === "keys") result(m.id, ["FAKE_KEY", "ANTHROPIC_API_KEY", "INVINCIBLE_AGENT_MODEL"].filter((k) => process.env[k]).join(",") || "none");
    else if (name === "exit") process.exit(3);
    else send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `no tool ${name}` } });
  } else if (m.method === "notifications/cancelled") {
    log(`cancelled ${m.params.requestId}`);
    clearTimeout(slow.get(m.params.requestId));
  } else if (m.id !== undefined && m.method) {
    send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
  }
});
