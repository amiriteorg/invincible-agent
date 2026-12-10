/**
 * Every request a run sends extends the one before it: the same system prompt, tools and settings, the earlier
 * messages exactly as they were sent, and new messages only after them. That is what lets an endpoint read the earlier
 * part from its cache, and caching is most of the price: DeepSeek bills a cached input token at a fiftieth of a fresh
 * one. In IA's recorded Terminal-Bench 2 runs (10 Dec 2026), 98.3–98.8% of input tokens were read from cache, and every
 * request that read more than the new part again came right after an image result, when older images are dropped on
 * purpose. This test keeps it so: a change that edits what was already sent (a timestamp in the system prompt, tools in
 * another order, reasoning or a result rewritten later) fails here. The edits a run makes on purpose (compaction,
 * dropping old images) are tested where they are made.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { startFakeModel, type RecordedRequest, type Script } from "./helpers/fake-model.ts";
import { png } from "./helpers/images.ts";
import { expectExit, modelArgs, runCli, tempDir, testEnv } from "./helpers/run.ts";

/** Anthropic's cache breakpoints move to the newest turn on each request; they mark the cached part, they aren't in it. */
function withoutBreakpoints(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutBreakpoints);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => k !== "cache_control")
        .map(([k, v]) => [k, withoutBreakpoints(v)]),
    );
  }
  return value;
}

/**
 * Request i+1 against request i: every field but the messages and max_tokens (the reply's bound, not part of the
 * prompt) the same, and the messages i sent, each as it was sent, at the start of the ones i+1 sends.
 */
function assertEachExtendsTheOneBefore(requests: readonly RecordedRequest[]): void {
  const shape = (r: RecordedRequest) => withoutBreakpoints(r.body) as Record<string, unknown>;
  for (let i = 1; i < requests.length; i++) {
    const before = shape(requests[i - 1]!);
    const now = shape(requests[i]!);
    const fields = (b: Record<string, unknown>) => Object.keys(b).filter((k) => k !== "messages" && k !== "max_tokens");
    assert.deepEqual(fields(now), fields(before), `request ${i + 1}: the same fields as request ${i}, in the same order`);
    for (const k of fields(before)) assert.equal(JSON.stringify(now[k]), JSON.stringify(before[k]), `request ${i + 1}: ${k} as request ${i} sent it`);
    const sent = before.messages as unknown[];
    const sending = now.messages as unknown[];
    assert.ok(sending.length > sent.length, `request ${i + 1} adds to the messages of request ${i}`);
    for (let m = 0; m < sent.length; m++) {
      assert.equal(JSON.stringify(sending[m]), JSON.stringify(sent[m]), `request ${i + 1}: message ${m} as request ${i} sent it`);
    }
  }
}

/**
 * A run with what a real one has between requests: reasoning sent back, two calls in a turn, a failing command, an
 * image read (one: no older image is dropped), and the done-gate's request, a message the run adds itself.
 */
const SCRIPT: Script[] = [
  { reasoning: "Write the file first.", toolCalls: [{ name: "write", arguments: { path: "a.txt", content: "A\n" } }] },
  {
    reasoning: "Look at the file and the picture, both at once.",
    text: "Checking both.",
    toolCalls: [
      { name: "bash", arguments: { command: "cat a.txt" } },
      { name: "read", arguments: { path: "shot.png" } },
    ],
  },
  { reasoning: "Try a command that fails.", toolCalls: [{ name: "bash", arguments: { command: "exit 3" } }] },
  { reasoning: "That is all.", text: "Done: a.txt holds A, and shot.png is a rectangle." },
  {
    reasoning: "Check it as the checker would.",
    toolCalls: [{ name: "verify", arguments: { checks: [{ requirement: "a.txt holds A", command: "grep -qx A a.txt" }] } }],
  },
  { text: "Checked: a.txt holds A. shot.png is a rectangle." },
];

describe("caching: each request extends the one before it", () => {
  let dir: ReturnType<typeof tempDir>;
  before(() => {
    dir = tempDir();
  });
  after(() => dir.cleanup());

  for (const style of ["openai", "anthropic"] as const) {
    it(`through a run with tools, reasoning, an image and the done-gate (${style === "openai" ? "Chat Completions" : "Messages API"})`, async () => {
      const work = join(dir.path, style);
      mkdirSync(work);
      writeFileSync(join(work, "shot.png"), png(24, 12));
      const model = await startFakeModel(style, SCRIPT);
      try {
        const run = await runCli(["-p", "Create a.txt containing A, and say what shot.png shows.", "--cwd", work, "--json", ...modelArgs(model.url, style)], {
          env: testEnv({ INVINCIBLE_AGENT_FINAL_CHECK: "on", INVINCIBLE_AGENT_IMAGES: "on" }),
        });
        expectExit(run, 0, model);
        assert.equal(model.requests.length, SCRIPT.length, "one request per scripted turn");
        assert.ok(
          run.events.some((e) => e.type === "notice" && e.kind === "final_check"),
          "the done-gate asked: a message the run added between two requests",
        );
        const second = JSON.stringify(model.requests[1]!.body.messages);
        assert.ok(second.includes("Write the file first."), "the first turn's reasoning goes back with it");
        assert.ok(second.includes(style === "openai" ? "image_url" : '"type":"image"') === false, "no image before the read");
        assert.ok(JSON.stringify(model.requests[2]!.body.messages).includes(style === "openai" ? "image_url" : '"type":"image"'), "the image read goes back");
        assertEachExtendsTheOneBefore(model.requests);
      } finally {
        await model.close();
      }
    });
  }
});
