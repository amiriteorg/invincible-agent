/**
 * Every request a run sends extends the one before it: the same system prompt, tools and settings, the earlier
 * messages exactly as they were sent, and new messages only after them. That is what lets an endpoint read the earlier
 * part from its cache, and caching is most of the price: DeepSeek bills a cached input token at a fiftieth of a fresh
 * one. In IA's recorded Terminal-Bench 2 runs (10 Dec 2026), 98.3–98.8% of input tokens were read from cache, and every
 * request that read more than the new part again came right after an image result, when older images are dropped on
 * purpose. This test keeps it so: a change that edits what was already sent (a timestamp in the system prompt, tools in
 * another order, reasoning or a result rewritten later) fails here. The one edit a run makes on purpose between two
 * such requests, dropping older images once more than 8 are held, is pinned here too: it changes only the messages
 * whose images go (each gets a note in their place), and once per batch of images. Compaction is tested where it is
 * made.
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

/** The note a message gets in place of its images when they are dropped (src/agent/context.ts, DROPPED_IMAGE). */
const DROPPED = "[the image was dropped from the conversation to save context; read the file again to see it]";
/** An image part, in either API's form. */
const isImagePart = (v: unknown): boolean =>
  !!v && typeof v === "object" && ((v as { type?: unknown }).type === "image_url" || (v as { type?: unknown }).type === "image");
const hasImage = (v: unknown): boolean =>
  Array.isArray(v) ? v.some(hasImage) : !!v && typeof v === "object" && (isImagePart(v) || Object.values(v).some(hasImage));
/** What a message says, in order: its content and text, as a string or in parts, images left out. */
const textOf = (v: unknown): string[] => {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(textOf);
  if (!v || typeof v !== "object" || isImagePart(v)) return [];
  const o = v as Record<string, unknown>;
  return [...textOf(o.content), ...(typeof o.text === "string" ? [o.text] : [])];
};
/** Who a message is from and what it answers: its role, and the ids and names it carries, at any depth. */
const idsOf = (v: unknown): string[] => {
  if (Array.isArray(v)) return v.flatMap(idsOf);
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) =>
    ["role", "tool_call_id", "tool_use_id", "id", "name"].includes(k) && typeof x === "string" ? [`${k}=${x}`] : idsOf(x),
  );
};

/**
 * The run's requests, each against the one before it: an extension (as assertEachExtendsTheOneBefore checks), or an
 * image drop. A drop edits only the messages whose images go, each keeping its text, with the note after it, and its
 * images gone, and those are the oldest messages that held images. Returns the requests (by index) that dropped.
 */
function dropsOf(requests: readonly RecordedRequest[]): number[] {
  const drops: number[] = [];
  const shape = (r: RecordedRequest) => withoutBreakpoints(r.body) as Record<string, unknown>;
  for (let i = 1; i < requests.length; i++) {
    const before = shape(requests[i - 1]!);
    const now = shape(requests[i]!);
    const fields = (b: Record<string, unknown>) => Object.keys(b).filter((k) => k !== "messages" && k !== "max_tokens");
    assert.deepEqual(fields(now), fields(before), `request ${i + 1}: the same fields as request ${i}`);
    for (const k of fields(before)) assert.equal(JSON.stringify(now[k]), JSON.stringify(before[k]), `request ${i + 1}: ${k} as request ${i} sent it`);
    const sent = before.messages as unknown[];
    const sending = now.messages as unknown[];
    assert.ok(sending.length > sent.length, `request ${i + 1} adds to the messages of request ${i}`);
    const changed = sent.map((_, m) => m).filter((m) => JSON.stringify(sending[m]) !== JSON.stringify(sent[m]));
    if (!changed.length) continue;
    drops.push(i);
    const withImages = sent.map((_, m) => m).filter((m) => hasImage(sent[m]));
    assert.deepEqual(changed, withImages.slice(0, changed.length), `request ${i + 1}: only the oldest messages that held images changed`);
    for (const m of changed) {
      assert.ok(!hasImage(sending[m]), `request ${i + 1}, message ${m}: its images gone`);
      assert.deepEqual(idsOf(sending[m]), idsOf(sent[m]), `request ${i + 1}, message ${m}: the same role and ids`);
      const was = textOf(sent[m]).join("\n");
      assert.equal(textOf(sending[m]).join("\n"), `${was}\n${DROPPED}`, `request ${i + 1}, message ${m}: its text as it was, then the note`);
    }
  }
  return drops;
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

    it(`but where older images are dropped: only their messages, once per batch (${style === "openai" ? "Chat Completions" : "Messages API"})`, async () => {
      const work = join(dir.path, `${style}-images`);
      mkdirSync(work);
      // 14 images read one a turn. More than 8 held drops all but the newest 4 at once: after the 9th read, then the 14th.
      const reads = 14;
      for (let n = 1; n <= reads; n++) writeFileSync(join(work, `shot-${n}.png`), png(20 + n, 12));
      const script: Script[] = [
        ...Array.from({ length: reads }, (_, k) => ({
          ...(k % 4 === 0 ? { reasoning: `Look at picture ${k + 1}.` } : {}),
          toolCalls: [{ name: "read", arguments: { path: `shot-${k + 1}.png` } }],
        })),
        { text: "They are rectangles, each a pixel wider than the one before." },
      ];
      const model = await startFakeModel(style, script);
      try {
        const run = await runCli(["-p", "Say what the 14 pictures shot-1.png to shot-14.png show.", "--cwd", work, "--json", ...modelArgs(model.url, style)], {
          env: testEnv({ INVINCIBLE_AGENT_IMAGES: "on" }),
        });
        expectExit(run, 0, model);
        assert.equal(model.requests.length, script.length, "one request per scripted turn");
        // Request k+1 carries the result of read k: the drops come with the 10th request and the 15th.
        assert.deepEqual(dropsOf(model.requests), [9, 14], "a drop with the 9th image, and with the 14th: once per batch");
        const last = model.requests.at(-1)!.body.messages as unknown[];
        assert.equal(last.filter(hasImage).length, 4, "the newest 4 images are still sent");
      } finally {
        await model.close();
      }
    });
  }
});
