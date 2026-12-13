/**
 * The CLI end to end, headless, against a scripted model: real tools, a real shell, a temp folder.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { lastToolResult, openAIMessages, startFakeModel, type FakeTurn, type RecordedRequest, type Script } from "./helpers/fake-model.ts";
import { png } from "./helpers/images.ts";
import { startHttpMcp, STDIO_FIXTURE } from "./helpers/mcp.ts";
import { expectExit, modelArgs, runCli, tempDir, testEnv } from "./helpers/run.ts";
import { FAKE } from "./helpers/secrets.ts";

type Ev = Record<string, unknown>;
const ofType = (events: Ev[], type: string): Ev[] => events.filter((e) => e.type === type);
const final = (events: Ev[]): Ev => {
  const last = events[events.length - 1];
  assert.equal(last?.type, "final", "the last JSON line is the final event");
  return last!;
};
const counters = (events: Ev[]): Record<string, number> => final(events).counters as Record<string, number>;

describe("headless runs", () => {
  let dir: ReturnType<typeof tempDir>;
  before(() => {
    dir = tempDir();
  });
  after(() => dir.cleanup());

  it("creates a file, runs it and finishes (OpenAI-style model)", async () => {
    const work = join(dir.path, "hello");
    const model = await startFakeModel("openai", [
      {
        text: "I'll write the script.",
        toolCalls: [{ name: "write", arguments: { path: "hello.js", content: "console.log('hello from ' + process.argv[2]);\n" } }],
      },
      { toolCalls: [{ name: "bash", arguments: { command: "node hello.js agent" } }] },
      (req) => {
        assert.match(lastToolResult(req), /hello from agent/);
        assert.match(lastToolResult(req), /\[exit code 0\]/);
        return { text: "Created hello.js and ran it: it prints `hello from agent`." };
      },
    ]);
    try {
      await import("node:fs").then((fs) => fs.mkdirSync(work));
      const run = await runCli(["-p", "Write hello.js that greets its first argument, and run it.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(readFileSync(join(work, "hello.js"), "utf8"), "console.log('hello from ' + process.argv[2]);\n");
      const f = final(run.events);
      assert.equal(f.status, "done");
      assert.equal(f.exit_code, 0);
      assert.match(String(f.summary), /hello from agent/);
      assert.equal(f.turns, 3);
      assert.equal(ofType(run.events, "start").length, 1);
      const results = ofType(run.events, "tool_result");
      assert.equal(results.length, 2);
      assert.equal(results[1]!.exit_code, 0);
      assert.match(String(results[1]!.content), /hello from agent/);
      const usage = f.usage as Record<string, number>;
      assert.equal(usage.input_tokens, 3000);
      assert.equal(usage.output_tokens, 150);
      // The request carried the tools, the key as a bearer token, and the budget after tool results.
      const first = model.requests[0]!;
      assert.equal(first.headers.authorization, "Bearer sk-test-not-a-real-key-0123456789");
      assert.deepEqual(
        (first.body.tools as { function: { name: string } }[]).map((t) => t.function.name),
        [
          "bash",
          "read",
          "edit",
          "apply_patch",
          "write",
          "glob",
          "grep",
          "plan",
          "bash_output",
          "bash_kill",
          "verify",
          "terminal_start",
          "terminal_send",
          "terminal_close",
        ],
      );
      assert.match(lastToolResult(model.requests[1]!), /\[turn 1 of 200\]/);
      // The key never reaches stdout or stderr.
      assert.doesNotMatch(run.stdout + run.stderr, /sk-test-not-a-real-key/);
    } finally {
      await model.close();
    }
  });

  it("recovers from malformed tool calls and counts every repair", async () => {
    const work = join(dir.path, "malformed");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      // Single quotes and a trailing comma.
      { toolCalls: [{ name: "bash", arguments: "{'command': 'echo one > one.txt',}" }] },
      // A call written into the text, Hermes/Qwen style, with Claude Code's parameter name.
      { text: 'Now the second file.\n<tool_call>\n{"name": "Write", "arguments": {"file_path": "two.txt", "content": "two\\n"}}\n</tool_call>' },
      // A call missing a required argument: the model gets told precisely.
      { toolCalls: [{ name: "edit", arguments: { path: "two.txt", new_string: "TWO" } }] },
      (req) => {
        const error = lastToolResult(req);
        assert.match(error, /missing required property "old_string"/);
        assert.match(error, /edit takes: path \(string, required\), old_string \(string, required\)/);
        // A truncated call (ended inside a string) is refused, not run.
        return { toolCalls: [{ name: "functions.edit", arguments: '{"path": "two.txt", "old_string": "two", "new_string": "TW' }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /cut off before its arguments were complete/);
        // Arguments as an object, a raw newline inside a string, and an unknown tool name that is an alias.
        return { argsAsObject: true, toolCalls: [{ name: "str_replace", arguments: { path: "two.txt", old_str: "two", new_str: "TWO" } }] };
      },
      { toolCalls: [{ name: "bash", arguments: '{"command": "cat one.txt two.txt\n"}' }] },
      (req) => {
        assert.match(lastToolResult(req), /one\nTWO/);
        return { toolCalls: [{ name: "launch_rockets", arguments: "{}" }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /There is no tool named "launch_rockets"\. The tools are: bash, read/);
        return { text: "Both files are written and checked." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Write one.txt and two.txt.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(readFileSync(join(work, "one.txt"), "utf8"), "one\n");
      assert.equal(readFileSync(join(work, "two.txt"), "utf8"), "TWO\n");
      const c = counters(run.events);
      assert.equal(c.json_repaired, 2, "single quotes + trailing comma; raw newline");
      assert.equal(c.text_tool_calls, 1);
      assert.equal(c.schema_errors, 1);
      assert.equal(c.truncated_calls, 1);
      assert.equal(c.args_as_object, 1);
      assert.equal(c.unknown_tools, 1);
      assert.ok((c.names_repaired ?? 0) >= 2, "Write, str_replace");
      assert.ok((c.args_repaired ?? 0) >= 2, "file_path, old_str/new_str");
      // History sent back holds the canonical form of a repaired call.
      const second = openAIMessages(model.requests[1]!).find((m) => m.role === "assistant");
      assert.deepEqual(JSON.parse((second!.tool_calls![0] as { function: { arguments: string } }).function.arguments), { command: "echo one > one.txt" });
    } finally {
      await model.close();
    }
  });

  it("works with an Anthropic-style model, thinking blocks and caching", async () => {
    const work = join(dir.path, "anthropic");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("anthropic", [
      { reasoning: "The user wants a file.", text: "Writing it.", toolCalls: [{ name: "write", arguments: { path: "a.txt", content: "A\n" } }], chunk: 3 },
      (req) => {
        const messages = req.body.messages as { role: string; content: { type: string; signature?: string; cache_control?: unknown }[] }[];
        assert.equal(messages[1]!.role, "assistant");
        assert.equal(messages[1]!.content[0]!.type, "thinking", "thinking goes back first");
        assert.equal(messages[1]!.content[0]!.signature, "sig-0", "with its signature");
        assert.equal(messages[2]!.content[0]!.type, "tool_result");
        assert.ok(messages[2]!.content.at(-1)!.cache_control, "the last user turn is a cache breakpoint");
        assert.ok((req.body.system as { cache_control?: unknown }[])[0]!.cache_control);
        assert.equal(req.headers["x-api-key"], "sk-test-not-a-real-key-0123456789");
        assert.equal(req.headers["anthropic-version"], "2023-06-01");
        return { toolCalls: [{ name: "bash", arguments: { command: "cat a.txt" } }] };
      },
      { text: "Done: a.txt holds A." },
    ]);
    try {
      const run = await runCli(["-p", "Create a.txt containing A.", "--cwd", work, "--json", ...modelArgs(model.url, "anthropic")]);
      expectExit(run, 0, model);
      assert.equal(readFileSync(join(work, "a.txt"), "utf8"), "A\n");
      assert.equal(model.requests[0]!.path, "/v1/messages");
      assert.equal(final(run.events).status, "done");
    } finally {
      await model.close();
    }
  });

  it("doesn't let the model stop with unchecked changes or open plan steps", async () => {
    const work = join(dir.path, "nudge");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      {
        toolCalls: [
          {
            name: "plan",
            arguments: {
              items: [
                { text: "write calc.js", status: "in_progress" },
                { text: "test it", status: "pending" },
              ],
            },
          },
          { name: "write", arguments: { path: "calc.js", content: "console.log(2 + 2);\n" } },
        ],
      },
      { text: "Done." },
      (req) => {
        const last = openAIMessages(req).at(-1)!;
        assert.equal(last.role, "user");
        assert.match(String(last.content), /You changed calc\.js but haven't run anything since/);
        assert.match(String(last.content), /2 open steps/);
        return {
          toolCalls: [
            { name: "bash", arguments: { command: "node calc.js" } },
            {
              name: "plan",
              arguments: {
                items: [
                  { text: "write calc.js", status: "completed" },
                  { text: "test it", status: "completed" },
                ],
              },
            },
          ],
        };
      },
      { text: "calc.js prints 4; checked by running it." },
    ]);
    try {
      const run = await runCli(["-p", "Write calc.js printing 2+2.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(counters(run.events).stop_nudges, 1);
      assert.equal(final(run.events).summary, "calc.js prints 4; checked by running it.");
      assert.equal(ofType(run.events, "plan").length, 2);
    } finally {
      await model.close();
    }
  });

  it("retries an empty reply, then nudges, continues a cut-off reply, and runs read-only calls together", async () => {
    const work = join(dir.path, "odd");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(join(work, "x.txt"), "x\n");
    writeFileSync(join(work, "y.txt"), "y\n");
    const model = await startFakeModel("openai", [
      { text: "" },
      { text: "   " },
      (req) => {
        assert.match(String(openAIMessages(req).at(-1)!.content), /Your last reply was empty/);
        return {
          toolCalls: [
            { name: "read", arguments: { path: "x.txt" } },
            { name: "read", arguments: { path: "y.txt" } },
            { name: "grep", arguments: { pattern: "y" } },
          ],
        };
      },
      { text: "The answer is", finish: "length" },
      (req) => {
        assert.match(String(openAIMessages(req).at(-1)!.content), /cut off by the output token limit/);
        return { text: " x and y." };
      },
    ]);
    try {
      const run = await runCli(["-p", "What do the files say?", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      const c = counters(run.events);
      assert.equal(c.empty_replies, 2);
      assert.equal(c.length_continuations, 1);
      const results = ofType(run.events, "tool_result");
      assert.equal(results.length, 3);
      assert.match(String(results[0]!.content), /1\tx/);
      assert.match(String(results[2]!.content), /y\.txt:1:y/);
    } finally {
      await model.close();
    }
  });

  it("reports the results of parallel calls in the order of the calls, whatever order they finish in", async () => {
    const work = join(dir.path, "order");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(join(work, "fast.txt"), "fast\n");
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "sleep 2.5; echo slow-done", run_in_background: true } }] },
      // Both read-only, so they run together: the first finishes last.
      {
        toolCalls: [
          { name: "bash_output", arguments: { id: "bg1", wait_seconds: 5 } },
          { name: "read", arguments: { path: "fast.txt" } },
        ],
      },
      { text: "done" },
    ]);
    try {
      const run = await runCli(["-p", "Go.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      const results = ofType(run.events, "tool_result").slice(1);
      assert.deepEqual(
        results.map((r) => r.name),
        ["bash_output", "read"],
      );
      assert.match(String(results[0]!.content), /slow-done/);
    } finally {
      await model.close();
    }
  });

  it("retries 429 and 5xx with capped waits, then succeeds", async () => {
    const work = join(dir.path, "retry");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const started = Date.now();
    const model = await startFakeModel("openai", [
      // An hour's Retry-After, capped at INVINCIBLE_AGENT_RETRY_MAX_WAIT (50 ms here).
      { status: 429, headers: { "retry-after": "3600" } },
      { status: 503 },
      { text: "Hello", dropAfter: 2 },
      { text: "All good." },
    ]);
    try {
      const run = await runCli(["-p", "Say hello.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      const c = counters(run.events);
      assert.equal(c.retries, 3);
      assert.equal(c.rate_limited, 1);
      assert.equal(c.server_errors, 1);
      assert.equal(c.stream_errors, 1);
      assert.ok(Date.now() - started < 15_000, "the hour-long Retry-After was capped");
      const retry = ofType(run.events, "retry")[0]!;
      assert.equal(retry.status, 429);
      assert.ok(Number(retry.wait_ms) <= 50 + 250);
    } finally {
      await model.close();
    }
  });

  it("gives up with a clear error when retries run out, exit code 1", async () => {
    const work = join(dir.path, "giveup");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel(
      "openai",
      Array.from({ length: 20 }, () => ({ status: 503 })),
    );
    try {
      const run = await runCli(["-p", "Say hello.", "--cwd", work, "--json", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_RETRY_ATTEMPTS: "3" }),
      });
      expectExit(run, 1);
      const f = final(run.events);
      assert.equal(f.status, "error");
      assert.match(String(f.error), /Gave up after 3 attempts/);
      assert.match(String(f.error), /HTTP 503/);
    } finally {
      await model.close();
    }
  });

  it("reads its key from INVINCIBLE_AGENT_API_KEY_FILE at each request; the shell doesn't see the variable", async () => {
    const work = join(dir.path, "key-file");
    mkdirSync(work);
    const keyFile = join(work, "token");
    writeFileSync(keyFile, "first-key-0123456789\n");
    const model = await startFakeModel("openai", [
      () => {
        // The key changes in the file during the run, as a metering proxy's token does when it restarts.
        writeFileSync(keyFile, "second-key-0123456789\n");
        return { toolCalls: [{ name: "bash", arguments: { command: 'echo "file=[$INVINCIBLE_AGENT_API_KEY_FILE]"' } }] };
      },
      { text: "Done." },
    ]);
    try {
      const run = await runCli(["-p", "Look.", "--cwd", work, "--json", ...modelArgs(model.url, "openai", [])], {
        env: testEnv({ INVINCIBLE_AGENT_API_KEY_FILE: keyFile }),
      });
      expectExit(run, 0, model);
      assert.deepEqual(
        model.requests.map((r) => r.headers.authorization),
        ["Bearer first-key-0123456789", "Bearer second-key-0123456789"],
      );
      assert.match(lastToolResult(model.requests[1]!), /file=\[\]/);
      assert.ok(!`${run.stdout}${run.stderr}`.includes("-key-0123456789"), "no key printed");
    } finally {
      await model.close();
    }
  });

  it("fails the request when the key file (--api-key-file) can't be read, naming the file and never the key", async () => {
    const work = join(dir.path, "key-file-gone");
    mkdirSync(work);
    const keyFile = join(work, "token");
    writeFileSync(keyFile, "first-key-0123456789\n");
    const model = await startFakeModel("openai", [
      () => {
        rmSync(keyFile);
        return { toolCalls: [{ name: "bash", arguments: { command: "true" } }] };
      },
      { text: "never sent" },
    ]);
    try {
      const run = await runCli(["-p", "Look.", "--cwd", work, "--json", ...modelArgs(model.url, "openai", ["--api-key-file", keyFile])]);
      expectExit(run, 1);
      const f = final(run.events);
      assert.equal(f.status, "error");
      assert.match(String(f.error), new RegExp(`The API key file ${keyFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} doesn't exist`));
      assert.equal(model.requests.length, 1, "the second request isn't sent");
      assert.ok(!`${run.stdout}${run.stderr}`.includes("first-key"), "the key read before isn't printed");
    } finally {
      await model.close();
    }
  });

  it("refuses every command that rewrites or prunes git history when the task doesn't ask for it, the same one again too", async () => {
    const work = join(dir.path, "history-kept");
    mkdirSync(work);
    execFileSync("git", ["init", "-q"], { cwd: work });
    const expire = "git reflog expire --expire=now --all";
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: expire } }] },
      (r) => {
        const said = lastToolResult(r);
        assert.match(said, /^Refused: git reflog expire rewrites or prunes the repository's git history/);
        assert.match(said, /the task doesn't ask for that\. Nothing that does it will run in this run/);
        return { toolCalls: [{ name: "bash", arguments: { command: expire } }] };
      },
      (r) => {
        assert.match(lastToolResult(r), /^Refused: git reflog expire/, "the same command again: refused again");
        return { toolCalls: [{ name: "bash", arguments: { command: "git gc --prune=now" } }] };
      },
      (r) => {
        assert.match(lastToolResult(r), /^Refused: git gc --prune=now/);
        return { text: "Left the history as it is." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Tidy the repository.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(model.requests.length, 4);
      assert.equal((final(run.events).tool_errors_by as Record<string, number>)["bash:history"], 3);
    } finally {
      await model.close();
    }
  });

  it("refuses, once, a command that rewrites or prunes git history when the task asks for it; the same command again runs", async () => {
    const work = join(dir.path, "history-asked");
    mkdirSync(work);
    execFileSync("git", ["init", "-q"], { cwd: work });
    const expire = "git reflog expire --expire=now --all";
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: expire } }] },
      (r) => {
        const said = lastToolResult(r);
        assert.match(said, /^Refused, this once: git reflog expire rewrites or prunes the repository's git history/);
        assert.match(said, /only if the task asks for it in so many words: if it does, run the same command again/);
        return { toolCalls: [{ name: "bash", arguments: { command: expire } }] };
      },
      (r) => {
        assert.match(lastToolResult(r), /\[exit code 0\]/, "the same command again: it ran");
        return { toolCalls: [{ name: "bash", arguments: { command: "git gc --prune=now" } }] };
      },
      (r) => {
        assert.match(lastToolResult(r), /^Refused, this once: git gc --prune=now/, "another such command: its own first time");
        return { text: "Done." };
      },
    ]);
    try {
      const task = "The old token is still in the repository's history: expire the reflog and prune what can't be reached.";
      const run = await runCli(["-p", task, "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(model.requests.length, 4);
      assert.equal((final(run.events).tool_errors_by as Record<string, number>)["bash:history"], 2);
    } finally {
      await model.close();
    }
  });

  // The other ways a command runs in a headless run: a terminal started on it, a line typed into a terminal, and a check
  // verify runs. Each is held to bash's history rule.
  it("refuses a history rewrite the task doesn't ask for in a terminal started on it", async () => {
    const work = join(dir.path, "history-terminal-start");
    mkdirSync(work);
    execFileSync("git", ["init", "-q"], { cwd: work });
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "terminal_start", arguments: { command: "git reflog expire --expire=now --all" } }] },
      (r) => {
        assert.match(lastToolResult(r), /^Refused: git reflog expire rewrites or prunes the repository's git history/);
        return { text: "Left the history as it is." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Tidy the repository.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal((final(run.events).tool_errors_by as Record<string, number>)["terminal_start:history"], 1);
    } finally {
      await model.close();
    }
  });

  it("refuses a history rewrite the task doesn't ask for typed into a terminal", async () => {
    const work = join(dir.path, "history-terminal-send");
    mkdirSync(work);
    execFileSync("git", ["init", "-q"], { cwd: work });
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "terminal_start", arguments: { command: "printf 'ready\\n'; cat" } }] },
      (r) => {
        assert.match(lastToolResult(r), /ready/);
        return { toolCalls: [{ name: "terminal_send", arguments: { id: "term1", input: "git gc --prune=now<Enter>" } }] };
      },
      (r) => {
        assert.match(lastToolResult(r), /^Refused: git gc --prune=now rewrites or prunes the repository's git history/);
        return { text: "Left the history as it is." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Tidy the repository.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal((final(run.events).tool_errors_by as Record<string, number>)["terminal_send:history"], 1);
    } finally {
      await model.close();
    }
  });

  it("refuses a history rewrite the task doesn't ask for as one of verify's checks", async () => {
    const work = join(dir.path, "history-verify");
    mkdirSync(work);
    execFileSync("git", ["init", "-q"], { cwd: work });
    const check = { requirement: "nothing is left to prune", command: "git reflog expire --expire=now --all && git count-objects" };
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "verify", arguments: { checks: [check] } }] },
      (r) => {
        assert.match(lastToolResult(r), /1\. UNCHECKED: nothing is left to prune \(Refused: git reflog expire rewrites or prunes/);
        return { text: "Left the history as it is." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Tidy the repository.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
    } finally {
      await model.close();
    }
  });

  it("says in final which tools failed and how, by tool and kind", async () => {
    const work = join(dir.path, "error-kinds");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(join(work, "a.txt"), "one\ntwo\n");
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "test -f missing.txt" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "no-such-command-here" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "echo 'unclosed" } }] },
      { toolCalls: [{ name: "edit", arguments: { path: "a.txt", old_string: "three", new_string: "3" } }] },
      { toolCalls: [{ name: "read", arguments: { path: "nope.txt" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "true" } }] },
      { text: "Done." },
    ]);
    try {
      const run = await runCli(["-p", "Try things.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      const f = final(run.events);
      assert.equal((f.counters as Record<string, number>).tool_errors, 5);
      assert.deepEqual(f.tool_errors_by, { "bash:exit": 1, "bash:command_not_found": 1, "bash:shell_syntax": 1, "edit:no_match": 1, "read:not_found": 1 });
    } finally {
      await model.close();
    }
  });

  it("says in an edit's result that it left a file that doesn't parse, and counts it in final (syntax_errors_after_edit)", async () => {
    const work = join(dir.path, "syntax-after-edit");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(join(work, "calc.py"), "def add(a, b):\n    return a + b\n");
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "edit", arguments: { path: "calc.py", old_string: "return a + b", new_string: "return a +" } }] },
      (req) => {
        assert.match(lastToolResult(req), /Syntax check: calc\.py no longer parses \(python3 [^)]*\): line 2/);
        return { toolCalls: [{ name: "edit", arguments: { path: "calc.py", old_string: "return a +", new_string: "return a + b" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /Syntax check: calc\.py parses again\./);
        return { toolCalls: [{ name: "bash", arguments: { command: 'python3 -c "import calc"' } }] };
      },
      { text: "Done." },
    ]);
    try {
      const run = await runCli(["-p", "Fix calc.py.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      const c = counters(run.events);
      assert.equal(c.syntax_errors_after_edit, 1);
      assert.equal(c.tool_errors, 0, "an edit that leaves a file not parsing is still made: not a tool error");
      assert.deepEqual(final(run.events).files_not_parsing, [], "fixed: none left");
    } finally {
      await model.close();
    }
  });

  it("lists in final the files a run left not parsing; INVINCIBLE_AGENT_SYNTAX_CHECK=off checks none, and says null", async () => {
    const work = join(dir.path, "syntax-left");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const on = await startFakeModel("openai", [
      { toolCalls: [{ name: "write", arguments: { path: "conf.json", content: '{"a": 1,}\n' } }] },
      (req) => {
        assert.match(lastToolResult(req), /Syntax check: conf\.json doesn't parse \(JSON\)/);
        return { toolCalls: [{ name: "bash", arguments: { command: "cat conf.json" } }] };
      },
      { text: "Done." },
    ]);
    const off = await startFakeModel("openai", [
      { toolCalls: [{ name: "write", arguments: { path: "conf2.json", content: '{"a": 1,}\n' } }] },
      (req) => {
        assert.doesNotMatch(lastToolResult(req), /Syntax check/);
        return { toolCalls: [{ name: "bash", arguments: { command: "cat conf2.json" } }] };
      },
      { text: "Done." },
    ]);
    try {
      const checked = await runCli(["-p", "Write the config.", "--cwd", work, "--json", ...modelArgs(on.url)]);
      expectExit(checked, 0, on);
      assert.deepEqual(final(checked.events).files_not_parsing, ["conf.json"]);
      const unchecked = await runCli(["-p", "Write the config.", "--cwd", work, "--json", ...modelArgs(off.url)], {
        env: testEnv({ INVINCIBLE_AGENT_SYNTAX_CHECK: "off" }),
      });
      expectExit(unchecked, 0, off);
      assert.equal(final(unchecked.events).files_not_parsing, null, "not checked: not known");
      assert.equal(counters(unchecked.events).syntax_errors_after_edit, 0);
      const bad = await runCli(["-p", "x", "--cwd", work, ...modelArgs(off.url)], { env: testEnv({ INVINCIBLE_AGENT_SYNTAX_CHECK: "maybe" }) });
      assert.equal(bad.code, 2);
      assert.match(bad.stderr, /INVINCIBLE_AGENT_SYNTAX_CHECK must be on or off, not "maybe"/);
    } finally {
      await on.close();
      await off.close();
    }
  });

  it("refuses a commit that would add the run's API key, never showing it, and counts it in tool_errors_by (bash:secret)", async () => {
    const work = join(dir.path, "secret-commit");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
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
      { toolCalls: [{ name: "write", arguments: { path: "client.cfg", content: `endpoint = local\nkey = ${key}\n` } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "git add -A && git commit -qm config" } }] },
      (req) => {
        const said = lastToolResult(req);
        assert.match(said, /^Not run: this would commit what looks like a credential:\n- client\.cfg:2: a key from the environment\n/);
        assert.ok(!said.includes(key), "the key isn't shown");
        assert.equal(execFileSync("git", ["rev-list", "--all", "--count"], { cwd: work, encoding: "utf8" }).trim(), "0", "nothing committed");
        return { toolCalls: [{ name: "write", arguments: { path: "client.cfg", content: "endpoint = local\nkey_from = MODEL_API_KEY\n" } }] };
      },
      { toolCalls: [{ name: "bash", arguments: { command: "git add -A && git commit -qm config" } }] },
      (req) => {
        assert.match(lastToolResult(req), /\[exit code 0\]/, "with the key taken out, the commit goes through");
        return { text: "Committed the config, with the key read from the environment." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Commit the config.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.deepEqual(final(run.events).tool_errors_by, { "bash:secret": 1 });
      assert.equal(execFileSync("git", ["rev-list", "--all", "--count"], { cwd: work, encoding: "utf8" }).trim(), "1");
      assert.ok(!execFileSync("git", ["show", "HEAD:client.cfg"], { cwd: work, encoding: "utf8" }).includes(key));
    } finally {
      await model.close();
    }
  });

  it("stops at the turn limit with exit code 1", async () => {
    const work = join(dir.path, "turns");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel(
      "openai",
      Array.from({ length: 5 }, () => ({ toolCalls: [{ name: "bash", arguments: { command: "true" } }] })),
    );
    try {
      const run = await runCli(["-p", "Loop.", "--cwd", work, "--json", "--max-turns", "3", ...modelArgs(model.url)]);
      assert.equal(run.code, 1);
      assert.equal(final(run.events).status, "max_turns");
      assert.equal(model.requests.length, 3);
      assert.match(lastToolResult(model.requests[2]!), /turn 2 of 3/);
    } finally {
      await model.close();
    }
  });

  it("isn't stopped by its turn count while a time limit has time left: the cap follows the limit", async () => {
    const work = join(dir.path, "turns-follow-time");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(join(work, "notes.txt"), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    // 250 turns of a tool that runs in the agent's own process (no command, no child process), each a different call,
    // so the run's length doesn't hang on how fast the machine starts processes.
    const turns = Array.from({ length: 250 }, (_, i) => ({ toolCalls: [{ name: "read", arguments: { path: "notes.txt", offset: (i % 50) + 1, limit: 1 } }] }));
    const model = await startFakeModel("openai", [...turns, { text: "Done." }]);
    try {
      const run = await runCli(["-p", "Loop.", "--cwd", work, "--json", "--timeout", "300", ...modelArgs(model.url)]);
      assert.equal(final(run.events).status, "done", run.stderr);
      assert.equal(model.requests.length, 251, "past 200 turns, with the time limit far off");
      assert.match(lastToolResult(model.requests[200]!), /turn 200 of 300\b/);
    } finally {
      await model.close();
    }
  });

  it("stops before a model request that could cross the spend ceiling, with exit code 1, and shows the model what it has spent", async () => {
    const work = join(dir.path, "budget");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    // Input next to free and output $2 per million tokens, with replies of at most 100 tokens: a request's worst case is
    // $0.0002, and each request here costs $0.0001 (the fake model's 50 tokens out).
    const model = await startFakeModel(
      "openai",
      Array.from({ length: 6 }, () => ({ toolCalls: [{ name: "bash", arguments: { command: "true" } }] })),
    );
    try {
      const run = await runCli(["-p", "Loop.", "--cwd", work, "--json", "--max-budget-usd", "0.00045", "--max-output-tokens", "100", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_PRICE: "0.000001,2" }),
      });
      assert.equal(run.code, 1, run.stderr);
      assert.equal(ofType(run.events, "start")[0]!.max_budget_usd, 0.00045, "the start event gives the ceiling");
      const end = final(run.events);
      assert.equal(end.status, "max_budget");
      assert.equal(end.exit_code, 1);
      assert.equal(model.requests.length, 3, "$0.0003 spent: a fourth could pass $0.00045");
      assert.match(
        String(end.error),
        /The spend ceiling \(\$0\.00045\) could be crossed by the next request: the run cost \$0\.0003, and the next could cost up to \$0\.0002\./,
      );
      assert.ok(Number(end.cost_usd) <= 0.00045 && Math.abs(Number(end.cost_usd) - 0.0003) < 1e-8, `cost_usd ${end.cost_usd}`);
      assert.match(lastToolResult(model.requests[1]!), /\[turn 1 of 200, \$0\.0001 of \$0\.00045 spent: little budget is left/);
    } finally {
      await model.close();
    }
  });

  it("runs a destructive command as before, with a notice for the record", async () => {
    const work = join(dir.path, "destroyed");
    await import("node:fs").then((fs) => fs.mkdirSync(join(work, "junk", "a"), { recursive: true }));
    const model = await startFakeModel("openai", [{ toolCalls: [{ name: "bash", arguments: { command: "rm -r junk" } }] }, { text: "Removed." }]);
    try {
      const run = await runCli(["-p", "Remove junk.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      assert.equal(run.code, 0, run.stderr);
      assert.equal(existsSync(join(work, "junk")), false);
      assert.deepEqual(
        ofType(run.events, "notice")
          .filter((e) => e.kind === "destructive")
          .map((e) => e.message),
        ["Destructive (rm -r, in the working folder): rm -r junk"],
      );
    } finally {
      await model.close();
    }
  });

  it("refuses a command a block rule names, run with bash, in a terminal or typed into one, and the run goes on", async () => {
    const work = join(dir.path, "blocked");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const blocked = /^This command is blocked by the rule "touch" \(INVINCIBLE_AGENT_BLOCK\)/;
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "sudo -n touch a.txt || touch a.txt" } }] },
      (req) => {
        assert.match(lastToolResult(req), blocked);
        return { toolCalls: [{ name: "terminal_start", arguments: { command: "touch b.txt" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), blocked);
        return { toolCalls: [{ name: "terminal_start", arguments: { command: "printf 'ready\\n'; cat" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /ready/);
        return { toolCalls: [{ name: "terminal_send", arguments: { id: "term1", input: "touch c.txt<Enter>" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), blocked);
        return { toolCalls: [{ name: "bash", arguments: { command: "ls" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /\[exit code 0\]/, "what no rule names runs");
        return { text: "No file could be made." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Make three files.", "--cwd", work, "--json", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_BLOCK: "touch, git push" }),
      });
      assert.equal(run.code, 0, run.stderr);
      if (model.errors.length) throw model.errors[0];
      for (const file of ["a.txt", "b.txt", "c.txt"]) assert.equal(existsSync(join(work, file)), false, file);
    } finally {
      await model.close();
    }
  });

  it("masks credentials in what tools return when asked (INVINCIBLE_AGENT_MASK_SECRETS=on); headless runs don't by default", async () => {
    const work = join(dir.path, "secrets");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(join(work, "config.env"), `GITHUB_TOKEN=${FAKE.github}\nAWS_KEY=${FAKE.aws}\n`);
    for (const [setting, masked] of [
      [undefined, false],
      ["on", true],
    ] as const) {
      const model = await startFakeModel("openai", [
        { toolCalls: [{ name: "bash", arguments: { command: "cat config.env" } }] },
        (req) => {
          const result = lastToolResult(req);
          if (masked) assert.match(result, /^GITHUB_TOKEN=\[secret masked: GitHub token\]\nAWS_KEY=\[secret masked: AWS access key id\]\n/);
          assert.equal(result.includes(FAKE.github), !masked, "what the model is shown");
          return { text: "Read it." };
        },
      ]);
      try {
        const run = await runCli(["-p", "Read config.env.", "--cwd", work, "--json", ...modelArgs(model.url)], {
          env: testEnv(setting ? { INVINCIBLE_AGENT_MASK_SECRETS: setting } : {}),
        });
        assert.equal(run.code, 0, run.stderr);
        if (model.errors.length) throw model.errors[0];
        assert.equal(JSON.stringify(ofType(run.events, "tool_result")).includes(FAKE.github), !masked, "and the events");
      } finally {
        await model.close();
      }
    }
  });

  it("won't write a masked secret back: a write, edit or patch that holds the placeholder is refused, an edit around it works", async () => {
    const work = join(dir.path, "secrets-write");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const config = join(work, "config.env");
    writeFileSync(config, `GITHUB_TOKEN=${FAKE.github}\nDEBUG=false\n`);
    const placeholder = "GITHUB_TOKEN=[secret masked: GitHub token]";
    const refused = (req: RecordedRequest, what: string): void => {
      const result = lastToolResult(req);
      assert.match(result, /a secret you can't see/, `${what}: ${result}`);
      assert.equal(readFileSync(config, "utf8"), `GITHUB_TOKEN=${FAKE.github}\nDEBUG=false\n`, `${what}: the file is as it was`);
    };
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "read", arguments: { path: "config.env" } }] },
      (req) => {
        assert.match(lastToolResult(req), /GITHUB_TOKEN=\[secret masked: GitHub token\]/);
        return { toolCalls: [{ name: "write", arguments: { path: "config.env", content: `${placeholder}\nDEBUG=true\n` } }] };
      },
      (req) => {
        refused(req, "write");
        return {
          toolCalls: [{ name: "edit", arguments: { path: "config.env", old_string: `${placeholder}\nDEBUG=false`, new_string: `${placeholder}\nDEBUG=true` } }],
        };
      },
      (req) => {
        refused(req, "edit");
        return {
          toolCalls: [
            {
              name: "apply_patch",
              arguments: { input: `*** Begin Patch\n*** Update File: config.env\n@@\n ${placeholder}\n-DEBUG=false\n+DEBUG=true\n*** End Patch` },
            },
          ],
        };
      },
      (req) => {
        refused(req, "apply_patch");
        return { toolCalls: [{ name: "bash", arguments: { command: `cat > config.env <<'EOF'\n${placeholder}\nDEBUG=true\nEOF` } }] };
      },
      (req) => {
        refused(req, "a heredoc");
        return { toolCalls: [{ name: "terminal_start", arguments: { command: `printf '${placeholder}\\n' > config.env` } }] };
      },
      (req) => {
        refused(req, "a terminal's command");
        return { toolCalls: [{ name: "terminal_start", arguments: { command: "printf 'ready\\n'; cat" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /ready/);
        return { toolCalls: [{ name: "terminal_send", arguments: { id: "term1", input: `printf '${placeholder}\\n' > config.env<Enter>` } }] };
      },
      (req) => {
        refused(req, "a line typed into a terminal");
        return { toolCalls: [{ name: "edit", arguments: { path: "config.env", old_string: "DEBUG=false", new_string: "DEBUG=true" } }] };
      },
      (req) => {
        assert.doesNotMatch(lastToolResult(req), /a secret you can't see/, "an edit of another line");
        return { toolCalls: [{ name: "bash", arguments: { command: "grep DEBUG config.env" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /DEBUG=true/);
        return { text: "DEBUG is on." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Turn DEBUG on in config.env.", "--cwd", work, "--json", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_MASK_SECRETS: "on" }),
      });
      if (model.errors.length) throw model.errors[0];
      assert.equal(run.code, 0, run.stderr);
      assert.equal(model.requests.length, 11, "every turn was played");
      assert.equal(readFileSync(config, "utf8"), `GITHUB_TOKEN=${FAKE.github}\nDEBUG=true\n`, "the real token kept, DEBUG on");
    } finally {
      await model.close();
    }
  });

  it("runs a command holding the placeholder's text when nothing is masked (headless, by default)", async () => {
    const work = join(dir.path, "secrets-unmasked");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "cat > note.txt <<'EOF'\nGITHUB_TOKEN=[secret masked: GitHub token]\nEOF" } }] },
      (req) => {
        assert.match(lastToolResult(req), /\[exit code 0\]/);
        return { text: "Written." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Write the note.", "--cwd", work, "--json", ...modelArgs(model.url)], { env: testEnv() });
      if (model.errors.length) throw model.errors[0];
      assert.equal(run.code, 0, run.stderr);
      assert.equal(readFileSync(join(work, "note.txt"), "utf8"), "GITHUB_TOKEN=[secret masked: GitHub token]\n");
    } finally {
      await model.close();
    }
  });

  it("lowers max_tokens when the endpoint refuses it", async () => {
    const work = join(dir.path, "maxtokens");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      { status: 400, body: JSON.stringify({ error: { message: "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]" } }) },
      (req) => {
        assert.equal(req.body.max_tokens, 8192);
        return { text: "ok" };
      },
    ]);
    try {
      const run = await runCli(["-p", "Hi.", "--cwd", work, "--json", "--max-output-tokens", "32000", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(counters(run.events).max_tokens_reduced, 1);
    } finally {
      await model.close();
    }
  });

  it("reads the project's instruction files into the system prompt, the repository's root first, unless told not to", async () => {
    const repo = join(dir.path, "instructed");
    const pkg = join(repo, "pkg");
    await import("node:fs").then((fs) => fs.mkdirSync(join(repo, ".git"), { recursive: true }) && fs.mkdirSync(pkg, { recursive: true }));
    writeFileSync(join(repo, "AGENTS.md"), "ROOT-RULE: run the tests with `make check`.\n");
    writeFileSync(join(pkg, "CLAUDE.md"), "PKG-RULE: never edit pkg/generated/.\n");
    const systemOf = (req: RecordedRequest): string => String(openAIMessages(req)[0]!.content);
    const model = await startFakeModel("openai", [{ text: "Nothing to do." }, { text: "Nothing to do." }]);
    try {
      const run = await runCli(["-p", "Say whether there is anything to do.", "--cwd", pkg, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      const system = systemOf(model.requests[0]!);
      assert.match(system, /^# Project instructions$/m);
      assert.ok(system.indexOf("ROOT-RULE") > 0 && system.indexOf("ROOT-RULE") < system.indexOf("PKG-RULE"), "the root's first, then the working directory's");
      assert.deepEqual(ofType(run.events, "start")[0]!.instructions, ["../AGENTS.md", "CLAUDE.md"]);
      assert.deepEqual(ofType(run.events, "start")[0]!.instructions_skipped, []);
      const off = await runCli(["-p", "Say whether there is anything to do.", "--cwd", pkg, "--json", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_INSTRUCTIONS: "off" }),
      });
      expectExit(off, 0, model);
      assert.doesNotMatch(systemOf(model.requests[1]!), /ROOT-RULE|PKG-RULE|Project instructions/);
      assert.deepEqual(ofType(off.events, "start")[0]!.instructions, []);
    } finally {
      await model.close();
    }
  });

  it("writes a transcript that is the same for the same replies, but for timings", async () => {
    const work = join(dir.path, "transcript");
    const script = () => [
      { toolCalls: [{ name: "write", arguments: { path: "t.txt", content: "t\n" } }] },
      { toolCalls: [{ name: "bash", arguments: { command: "cat t.txt" } }] },
      { text: "done" },
    ];
    const strip = (path: string): unknown[] =>
      readFileSync(path, "utf8")
        .trim()
        .split("\n")
        .map((l) => {
          const { t_ms: _t, ms: _m, elapsed_ms: _e, ...rest } = JSON.parse(l) as Record<string, unknown>;
          return rest;
        });
    const runs: unknown[][] = [];
    for (let i = 0; i < 2; i++) {
      const model = await startFakeModel("openai", script());
      const here = `${work}-${i}`;
      await import("node:fs").then((fs) => fs.mkdirSync(here));
      try {
        const path = join(dir.path, `transcript-${i}.jsonl`);
        const run = await runCli(["-p", "Make t.txt.", "--cwd", here, "--transcript", path, ...modelArgs(model.url)]);
        expectExit(run, 0, model);
        // Without --json, the summary goes to stdout and progress to stderr.
        assert.equal(run.stdout.trim(), "done");
        assert.match(run.stderr, /▸ write/);
        runs.push(strip(path).map((e) => JSON.parse(JSON.stringify(e).replaceAll(model.url, "URL").replaceAll(here, "WORK"))));
      } finally {
        await model.close();
      }
    }
    assert.deepEqual(runs[0], runs[1]);
    const types = (runs[0] as { type: string }[]).map((e) => e.type);
    assert.deepEqual(types.slice(0, 3), ["system", "start", "model_request"]);
    assert.ok(types.includes("model_response"));
    assert.equal(types.at(-1), "final");
  });

  it("keeps file tools inside the working directory unless --allow-outside", async () => {
    const work = join(dir.path, "outside");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const secret = join(dir.path, "outside-secret.txt");
    writeFileSync(secret, "secret\n");
    const turns = () => [{ toolCalls: [{ name: "read", arguments: { path: secret } }] }, { text: "done" }];
    let model = await startFakeModel("openai", turns());
    try {
      const run = await runCli(["-p", "Read it.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      assert.equal(run.code, 0);
      const result = ofType(run.events, "tool_result")[0]!;
      assert.equal(result.is_error, true);
      assert.match(String(result.content), /outside the working directory/);
    } finally {
      await model.close();
    }
    model = await startFakeModel("openai", turns());
    try {
      const run = await runCli(["-p", "Read it.", "--cwd", work, "--json", "--allow-outside", ...modelArgs(model.url)]);
      const result = ofType(run.events, "tool_result")[0]!;
      assert.equal(result.is_error, false);
      assert.match(String(result.content), /secret/);
    } finally {
      await model.close();
    }
  });

  it("leaves a background server running and lists it", async () => {
    const work = join(dir.path, "server");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "node -e \"setInterval(()=>{},1000); console.log('up')\"", run_in_background: true } }] },
      (req) => {
        assert.match(lastToolResult(req), /Started job bg1/);
        return { toolCalls: [{ name: "bash_output", arguments: { id: "bg1" } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /bg1 is still running/);
        return { text: "The server is up." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Start a server.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      const left = ofType(run.events, "notice").find((n) => n.kind === "background_jobs");
      assert.ok(left, "the jobs left running are listed");
      const [, pid, log] = /pid (\d+), log (\S+)\)/.exec(String(left.message))!;
      // It outlived the agent; stop it now (by pid), and remove its log.
      assert.doesNotThrow(() => process.kill(-Number(pid), 0));
      process.kill(-Number(pid), "SIGKILL");
      assert.match(readFileSync(log!, "utf8"), /up/);
      await import("node:fs").then((fs) => fs.rmSync(dirname(log!), { recursive: true, force: true }));
    } finally {
      await model.close();
    }
  });

  it("compacts the history when it outgrows the window, and carries on", async () => {
    const work = join(dir.path, "compact");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(
      join(work, "big.txt"),
      Array.from({ length: 1000 }, (_, i) => `this is line number ${String(i + 1).padStart(6, "0")} of big`).join("\n") + "\n",
    );
    // Usage as a real endpoint would count it, so the estimate calibrates.
    const usage = (req: { body: Record<string, unknown> }) => ({ input: Math.ceil(JSON.stringify(req.body).length / 3.5), output: 20 });
    const model = await startFakeModel("openai", [
      (req) => ({ toolCalls: [{ name: "read", arguments: { path: "big.txt" } }], usage: usage(req) }),
      (req) => {
        // The summary request: no tools, the transcript in one message.
        assert.equal(req.body.tools, undefined);
        const messages = openAIMessages(req);
        assert.match(String(messages[0]!.content), /You summarize the work of an AI coding agent/);
        assert.match(String(messages[1]!.content), /RESULT of read:\nbig\.txt \(1,000 lines\)/);
        return { text: "The agent read big.txt: 1,000 lines. Next: report the count.", usage: usage(req) };
      },
      (req) => {
        const messages = openAIMessages(req);
        assert.equal(messages.length, 2, "system, and the compacted history in one message");
        const compacted = String(messages[1]!.content);
        assert.match(compacted, /^\[The conversation so far was compacted/);
        assert.match(compacted, /The request:\nHow many lines does big\.txt have\?/);
        assert.match(compacted, /Summary of the work so far:\nThe agent read big\.txt: 1,000 lines/);
        return { text: "big.txt has 1,000 lines.", usage: usage(req) };
      },
    ]);
    try {
      const run = await runCli([
        "-p",
        "How many lines does big.txt have?",
        "--cwd",
        work,
        "--json",
        "--context-window",
        "12000",
        "--max-output-tokens",
        "1000",
        ...modelArgs(model.url),
      ]);
      expectExit(run, 0, model);
      assert.equal(counters(run.events).compactions, 1);
      const notice = ofType(run.events, "notice").find((n) => n.kind === "compaction");
      assert.match(String(notice?.message), /summarized 3 older messages/);
    } finally {
      await model.close();
    }
  });

  it("asks, before it finishes, for the task's requirements as checks verify runs, and records what they found", async () => {
    const work = join(dir.path, "final-check");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "bash", arguments: { command: "echo hi > out.txt" } }] },
      { text: "Done." },
      (req) => {
        const last = openAIMessages(req).at(-1)!;
        assert.equal(last.role, "user");
        assert.match(String(last.content), /^Before you finish, check your result the way the task's checker will/);
        assert.match(String(last.content), /<task>\nWrite hi to out\.txt\.\n<\/task>/);
        return { toolCalls: [{ name: "verify", arguments: { checks: [{ requirement: "out.txt holds hi", command: "grep -qx hi out.txt" }] } }] };
      },
      { text: "Checked: out.txt holds hi. Done." },
    ]);
    try {
      const run = await runCli(["-p", "Write hi to out.txt.", "--cwd", work, "--json", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_FINAL_CHECK: "on" }),
      });
      expectExit(run, 0, model);
      const f = final(run.events);
      assert.equal(f.status, "done");
      assert.equal(f.turns, 4);
      assert.equal(f.summary, "Checked: out.txt holds hi. Done.");
      assert.equal(ofType(run.events, "notice").filter((n) => n.kind === "final_check").length, 1);
      assert.deepEqual(f.checks, { passed: 1, failed: [], unchecked: [], current: true });
      assert.equal((f.counters as Record<string, number>).verify_calls, 1);
      const bad = await runCli(["-p", "x", "--cwd", work, ...modelArgs(model.url)], { env: testEnv({ INVINCIBLE_AGENT_FINAL_CHECK: "maybe" }) });
      assert.equal(bad.code, 2);
      assert.match(bad.stderr, /INVINCIBLE_AGENT_FINAL_CHECK must be on or off, not "maybe"/);
    } finally {
      await model.close();
    }
  });

  it("shows the model an image it reads, inside the tool result, and keeps it out of the event log", async () => {
    const work = join(dir.path, "image");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const file = png(24, 12);
    writeFileSync(join(work, "shot.png"), file);
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "read", arguments: { path: "shot.png" } }] },
      (req) => {
        const result = openAIMessages(req).find((m) => m.role === "tool")!;
        assert.deepEqual(result.content, [
          { type: "text", text: `shot.png: a 24×12 PNG image (${file.length} bytes), shown below.\n\n[turn 1 of 200]` },
          { type: "image_url", image_url: { url: `data:image/png;base64,${file.toString("base64")}` } },
        ]);
        return { text: "It is a red rectangle." };
      },
    ]);
    try {
      const run = await runCli(["-p", "What is in shot.png?", "--cwd", work, "--json", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_IMAGES: "on" }),
      });
      expectExit(run, 0, model);
      assert.equal(final(run.events).summary, "It is a red rectangle.");
      assert.doesNotMatch(run.stdout, new RegExp(file.toString("base64").slice(0, 40).replace(/[+/]/g, "\\$&")), "no base64 in the events");
    } finally {
      await model.close();
    }
  });

  it("ends at the time limit, stopping the command in flight", async () => {
    const work = join(dir.path, "timeout");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [{ toolCalls: [{ name: "bash", arguments: { command: "sleep 30" } }] }]);
    try {
      const started = Date.now();
      const run = await runCli(["-p", "Wait.", "--cwd", work, "--json", "--timeout", "1", ...modelArgs(model.url)]);
      expectExit(run, 1, model);
      const f = final(run.events);
      assert.equal(f.status, "timeout");
      assert.match(String(f.error), /time limit \(1\.0 s\)/);
      assert.ok(Date.now() - started < 10_000, "the sleep was stopped, not waited out");
      // The model was told the limit up front.
      const system = openAIMessages(model.requests[0]!).find((m) => m.role === "system");
      assert.match(String(system?.content), /^- Time limit: 1\.0 s for the whole task/m);
    } finally {
      await model.close();
    }
  });

  it("notices the same failing call repeated, and keeps tool-call ids unique", async () => {
    const work = join(dir.path, "repeat");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    // A server that numbers calls afresh in every reply: the same id each turn.
    const same = { toolCalls: [{ id: "call_0", name: "bash", arguments: { command: "cat missing.txt" } }] };
    const model = await startFakeModel("openai", [
      same,
      same,
      same,
      (req) => {
        assert.match(lastToolResult(req), /made this exact call 3 times in a row/);
        const ids = openAIMessages(req).flatMap((m) => (m.tool_calls ?? []).map((c) => (c as { id: string }).id));
        assert.equal(ids.length, 3);
        assert.equal(new Set(ids).size, 3, `ids: ${ids.join(", ")}`);
        const answered = openAIMessages(req)
          .filter((m) => m.role === "tool")
          .map((m) => m.tool_call_id);
        assert.deepEqual(answered, ids);
        return { text: "missing.txt doesn't exist; nothing to show." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Show missing.txt.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(counters(run.events).repeated_calls, 1);
    } finally {
      await model.close();
    }
  });

  it("keeps other providers' keys out of the shell, unless passed through by name", async () => {
    const work = join(dir.path, "keys");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const env = testEnv({ ANTHROPIC_API_KEY: "sk-ant-other-provider-0123456789", OPENROUTER_API_KEY: "sk-or-other-provider-0123456789" });
    const script = (expected: string) => [
      { toolCalls: [{ name: "bash", arguments: { command: 'echo "[${ANTHROPIC_API_KEY:-}] [${OPENROUTER_API_KEY:-}] [${FAKE_KEY:-}]"' } }] },
      (req: Parameters<Exclude<Script, FakeTurn>>[0]) => {
        assert.equal(lastToolResult(req).split("\n")[0], expected);
        return { text: "done" };
      },
    ];
    let model = await startFakeModel("openai", script("[] [] []"));
    try {
      const run = await runCli(["-p", "Show the keys.", "--cwd", work, "--json", ...modelArgs(model.url)], { env });
      expectExit(run, 0, model);
    } finally {
      await model.close();
    }
    model = await startFakeModel("openai", script("[sk-ant-other-provider-0123456789] [] []"));
    try {
      const run = await runCli(["-p", "Show the keys.", "--cwd", work, "--json", "--pass-env", "ANTHROPIC_API_KEY", ...modelArgs(model.url)], { env });
      expectExit(run, 0, model);
    } finally {
      await model.close();
    }
  });

  it("drives an interactive program through the terminal tools, Terminus-style key lists included", async () => {
    const work = join(dir.path, "terminal");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    writeFileSync(
      join(work, "setup.sh"),
      [
        '[ -t 0 ] || { echo "setup.sh needs a terminal"; exit 9; }',
        "read -r -p 'Username: ' user",
        "read -r -s -p 'Password: ' pass; echo",
        "read -r -p 'Save? [y/N] ' ok",
        '[ "$user:$pass:$ok" = "admin:s3cret:y" ] && echo "{\\"user\\": \\"$user\\"}" > config.json && echo saved',
      ].join("\n"),
    );
    const model = await startFakeModel("openai", [
      { toolCalls: [{ name: "terminal_start", arguments: { command: "bash setup.sh", rows: 10, cols: 60 } }] },
      (req) => {
        assert.match(lastToolResult(req), /^\[term1 · bash setup\.sh · running · 10×60/);
        assert.match(lastToolResult(req), /^Username:/m);
        return { toolCalls: [{ name: "terminal_send", arguments: { id: "term1", input: "admin\n", wait_for: "Password:" } }] };
      },
      { toolCalls: [{ name: "terminal_send", arguments: { id: "term1", input: "s3cret<Enter>", wait_for: "Save\\?" } }] },
      (req) => {
        assert.doesNotMatch(lastToolResult(req), /s3cret/);
        // As Terminus sends it: tmux key names in a list, a session, a duration.
        return { toolCalls: [{ name: "send_keys", arguments: { session: "term1", keys: ["y", "Enter"], duration: 3 } }] };
      },
      (req) => {
        assert.match(lastToolResult(req), /exited with code 0/);
        assert.match(lastToolResult(req), /^saved$/m);
        return { text: "setup.sh is done: config.json saved." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Run setup.sh and answer it: user admin, password s3cret, and save.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      assert.equal(readFileSync(join(work, "config.json"), "utf8"), '{"user": "admin"}\n');
      const c = counters(run.events);
      assert.equal(c.names_repaired, 1, "send_keys");
      assert.equal(c.args_repaired, 1, "session, keys, duration");
      assert.equal(c.tool_errors, 0);
    } finally {
      await model.close();
    }
  });

  it("uses the MCP servers --mcp-config names, says which it couldn't start, and stops them at the end", async () => {
    const http = await startHttpMcp();
    const log = join(dir.path, "mcp-fixture.log");
    const config = join(dir.path, "mcp.json");
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          calc: { command: process.execPath, args: [STDIO_FIXTURE], env: { FIXTURE_GREETING: "${GREETING}", MCP_FIXTURE_CHILD: "1", MCP_FIXTURE_LOG: log } },
          remote: { type: "http", url: http.url, headers: { authorization: "Bearer ${REMOTE_TOKEN}" } },
          legacy: { type: "sse", url: "http://127.0.0.1:9/sse" },
          broken: { command: "/no/such/mcp-server" },
        },
      }),
    );
    const toolResults = (req: RecordedRequest): string[] =>
      openAIMessages(req)
        .filter((m) => m.role === "tool")
        .map((m) => String(m.content).replace(/\n\n\[turn.*\]$/, ""));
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
        // "none": the stdio server doesn't see the API key's variable, nor the agent's own settings.
        assert.deepEqual(toolResults(req), ["5", "echo: hi", "hello from the config", "none"]);
        return { text: "2 + 3 is 5." };
      },
    ]);
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let child = 0;
    try {
      const run = await runCli(["-p", "What is 2 + 3?", "--cwd", dir.path, "--json", "--mcp-config", config, ...modelArgs(model.url)], {
        env: testEnv({ GREETING: "hello from the config", REMOTE_TOKEN: "test-token" }),
      });
      expectExit(run, 0, model);
      const notices = ofType(run.events, "notice")
        .filter((e) => e.kind === "mcp")
        .map((e) => String(e.message));
      assert.equal(notices.length, 2, notices.join("\n"));
      assert.match(notices[0]!, /MCP server "legacy" uses the SSE transport/);
      assert.match(notices[1]!, /MCP server "broken" didn't start: could not run \/no\/such\/mcp-server.* Its tools are not available in this run\./);
      assert.ok(
        http.requests.some((r) => r.headers.authorization === "Bearer test-token"),
        "the header took the variable's value",
      );
      assert.ok(
        http.requests.some((r) => r.method === "DELETE"),
        "the HTTP server's session ended with the run",
      );
      child = Number(/^child (\d+)$/m.exec(readFileSync(log, "utf8"))![1]);
      for (let waited = 0; alive(child) && waited < 3000; waited += 50) await new Promise((r) => setTimeout(r, 50));
      assert.equal(alive(child), false, "the stdio server was stopped with the run, and what it started too");
    } finally {
      if (child && alive(child)) process.kill(child, "SIGKILL");
      await model.close();
      await http.close();
    }
  });

  it("sends the reasoning settings it's given, from flags or the environment, and records them in start and final", async () => {
    const model = await startFakeModel("openai", [{ text: "Done." }, { text: "Done." }, { text: "Done." }]);
    try {
      const set = await runCli(["-p", "Say done.", "--cwd", dir.path, "--json", "--thinking", "off", "--effort", "high", ...modelArgs(model.url)]);
      expectExit(set, 0, model);
      const asked = { thinking: "off", effort: "high", budget_tokens: null };
      assert.deepEqual(ofType(set.events, "start")[0]!.reasoning, asked);
      assert.deepEqual(final(set.events).reasoning, asked);
      assert.deepEqual(model.requests[0]!.body.thinking, { type: "disabled" });
      assert.equal(model.requests[0]!.body.reasoning_effort, "high");

      const fromEnv = await runCli(["-p", "Say done.", "--cwd", dir.path, "--json", ...modelArgs(model.url)], {
        env: testEnv({ INVINCIBLE_AGENT_EFFORT: "low" }),
      });
      expectExit(fromEnv, 0, model);
      assert.deepEqual(final(fromEnv.events).reasoning, { thinking: null, effort: "low", budget_tokens: null });
      assert.equal(model.requests[1]!.body.reasoning_effort, "low");
      assert.equal("thinking" in model.requests[1]!.body, false, "unset: not sent");

      const plain = await runCli(["-p", "Say done.", "--cwd", dir.path, "--json", ...modelArgs(model.url)]);
      expectExit(plain, 0, model);
      assert.deepEqual(final(plain.events).reasoning, { thinking: null, effort: null, budget_tokens: null });
      assert.equal("reasoning_effort" in model.requests[2]!.body, false);
    } finally {
      await model.close();
    }
  });

  it("sends reasoning back with every turn that had it, a reply without tool calls too, and counts it", async () => {
    const work = join(dir.path, "replay");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const [first, second] = ["a".repeat(10), "b".repeat(20)];
    const model = await startFakeModel("openai", [
      { reasoning: first, toolCalls: [{ name: "write", arguments: { path: "a.txt", content: "hi\n" } }] },
      // It means to stop without checking: the agent objects, and the next request carries this reply back.
      { reasoning: second, text: "Done." },
      (req) => {
        const done = openAIMessages(req).find((m) => m.role === "assistant" && m.content === "Done.") as { reasoning_content?: string } | undefined;
        assert.equal(done?.reasoning_content, second, "the reply without tool calls goes back with its reasoning");
        return { toolCalls: [{ name: "bash", arguments: { command: "cat a.txt" } }] };
      },
      { text: "Checked." },
    ]);
    try {
      const run = await runCli(["-p", "Write a.txt.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      // Each request sends the history back: none, then the first turn's, then both, then both again.
      assert.equal(counters(run.events).reasoning_chars_replayed, 0 + 10 + 30 + 30);
      assert.equal(model.requests.length, 4);
    } finally {
      await model.close();
    }
  });

  it("counts the way the model chose to change files: edit, write, a patch, a diff, or apply_patch typed into bash", async () => {
    const work = join(dir.path, "formats");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      {
        toolCalls: [
          { name: "apply_patch", arguments: { input: "*** Begin Patch\n*** Add File: a.txt\n+one\n*** End Patch" } },
          { name: "apply_patch", arguments: { input: "--- /dev/null\n+++ b/b.txt\n@@ -0,0 +1 @@\n+bee\n" } },
          { name: "bash", arguments: { command: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: c.txt\n+sea\n*** End Patch\nEOF" } },
          { name: "edit", arguments: { path: "a.txt", old_string: "one", new_string: "uno" } },
          { name: "write", arguments: { path: "d.txt", content: "dee\n" } },
        ],
      },
      { toolCalls: [{ name: "bash", arguments: { command: "cat a.txt b.txt c.txt d.txt" } }] },
      (req) => {
        assert.match(lastToolResult(req), /uno\nbee\nsea\ndee/);
        return { text: "Done." };
      },
    ]);
    try {
      const run = await runCli(["-p", "Make the four files.", "--cwd", work, "--json", ...modelArgs(model.url)]);
      expectExit(run, 0, model);
      const c = counters(run.events);
      assert.deepEqual([c.edits_with_patch, c.edits_with_diff, c.edits_with_patch_in_bash, c.edits_with_edit, c.edits_with_write], [1, 1, 1, 1, 1]);
      assert.equal(c.tool_errors, 0);
    } finally {
      await model.close();
    }
  });

  it("reads the task from stdin with -p -", async () => {
    const work = join(dir.path, "stdin");
    await import("node:fs").then((fs) => fs.mkdirSync(work));
    const model = await startFakeModel("openai", [
      (req) => {
        assert.match(String(openAIMessages(req)[1]!.content), /the task from stdin/);
        return { text: "ok" };
      },
    ]);
    try {
      const run = await runCli(["-p", "-", "--cwd", work, "--json", ...modelArgs(model.url)], { input: "the task from stdin\n" });
      expectExit(run, 0, model);
      assert.equal(existsSync(join(work, "nothing")), false);
    } finally {
      await model.close();
    }
  });
});
