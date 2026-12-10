import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  dropOldImages,
  historyChars,
  imageTokens,
  isGarbled,
  keepFrom,
  messageChars,
  pruneToolResults,
  renderTranscript,
  REQUEST_KEPT_CHARS,
  TokenEstimator,
} from "../src/agent/context.ts";
import type { ChatMessage } from "../src/providers/types.ts";
import { cleanTerminalOutput, collapseRepeatedLines, formatDuration, truncateMiddle } from "../src/util/text.ts";
import { globToRegExp } from "../src/util/glob.ts";

const history = (): ChatMessage[] => [
  { role: "user", content: "task" },
  { role: "assistant", content: "", toolCalls: [{ id: "1", name: "read", arguments: '{"path":"a"}' }] },
  { role: "tool", toolCallId: "1", name: "read", content: "A".repeat(5000) },
  { role: "assistant", content: "", toolCalls: [{ id: "2", name: "bash", arguments: '{"command":"ls"}' }] },
  { role: "tool", toolCallId: "2", name: "bash", content: "B".repeat(5000) },
  { role: "assistant", content: "", toolCalls: [{ id: "3", name: "bash", arguments: '{"command":"pwd"}' }] },
  { role: "tool", toolCallId: "3", name: "bash", content: "short" },
];

describe("context", () => {
  it("drops old tool outputs, keeping the latest", () => {
    const h = history();
    const r = pruneToolResults(h, 1);
    assert.equal(r.pruned, 2);
    assert.match((h[2] as { content: string }).content, /^\[output removed to save context: read returned 5,000 characters/);
    assert.equal((h[6] as { content: string }).content, "short");
    assert.equal(pruneToolResults(h, 1).pruned, 0, "pruning twice changes nothing");
  });

  it("keeps the latest whole turns, starting at an assistant message", () => {
    const h = history();
    assert.equal(keepFrom(h, 200), 5);
    assert.equal(keepFrom(h, 6000), 3);
    assert.equal(keepFrom(h, 10), -1);
  });

  it("renders the transcript for a summary, cut to size", () => {
    const text = renderTranscript(history(), 3000);
    assert.ok(text.length < 3300);
    assert.match(text, /^USER:\ntask/);
    assert.match(text, /CALL read \{"path":"a"\}/);
  });

  it("renders a request whole up to REQUEST_KEPT_CHARS, and cuts one longer", () => {
    const sized = (n: number): string => {
      const middle = " MIDDLE OF THE REQUEST ";
      const side = (n - middle.length) / 2;
      return `${"a".repeat(Math.floor(side))}${middle}${"b".repeat(Math.ceil(side))}`;
    };
    assert.equal(sized(REQUEST_KEPT_CHARS).length, REQUEST_KEPT_CHARS);
    assert.match(renderTranscript([{ role: "user", content: sized(REQUEST_KEPT_CHARS) }], 1_000_000), /MIDDLE OF THE REQUEST/, "at the bound: whole");
    assert.doesNotMatch(renderTranscript([{ role: "user", content: sized(REQUEST_KEPT_CHARS + 1) }], 1_000_000), /MIDDLE OF THE REQUEST/, "past it: cut");
  });

  it("renders an earlier compaction's summary whole, where it cuts other requests", () => {
    const earlier = `[The conversation so far was compacted to stay within the model's context window.]\n\nThe request:\ntask\n\nSummary of the work so far:\n${"a".repeat(REQUEST_KEPT_CHARS)} MIDDLE OF THE EARLIER SUMMARY ${"b".repeat(REQUEST_KEPT_CHARS)}`;
    const long = `${"c".repeat(REQUEST_KEPT_CHARS)} MIDDLE OF A LONG REQUEST ${"d".repeat(REQUEST_KEPT_CHARS)}`;
    const text = renderTranscript(
      [
        { role: "user", content: earlier },
        { role: "user", content: long },
      ],
      1_000_000,
    );
    assert.match(text, /MIDDLE OF THE EARLIER SUMMARY/, "the summary isn't cut at REQUEST_KEPT_CHARS");
    assert.doesNotMatch(text, /MIDDLE OF A LONG REQUEST/, "a long request still is");
  });

  it("keeps an earlier compaction's message whole when the transcript is over its bound, and cuts the turns after it", () => {
    const earlier = `[The conversation so far was compacted to stay within the model's context window.]\n\nThe request:\ntask\n\nSummary of the work so far:\n${"a".repeat(16_000)} MIDDLE OF THE EARLIER SUMMARY ${"b".repeat(4_000)}`;
    const later: ChatMessage[] = [1, 2, 3].map((i) => ({ role: "user", content: `request ${i} ${"r".repeat(5_000)}` }));
    // 20,000 characters of the earlier message, past half the bound, and 15,000 after it: over 30,000 in all.
    const text = renderTranscript([{ role: "user", content: earlier }, ...later], 30_000);
    assert.ok(text.startsWith(`USER:\n${earlier}\n\n`), "the earlier message, whole");
    assert.match(text, /omitted from the middle/, "the turns after it, cut");
    assert.match(text, /r\n*$/, "the latest of them still ends the transcript");
    assert.ok(text.length <= 30_200, `within the bound, with the cut's note: ${text.length}`);
    // One over the bound by itself is cut with the rest, as before.
    const huge = `[The conversation so far was compacted to stay within the model's context window.]\n\n${"h".repeat(40_000)}`;
    assert.ok(renderTranscript([{ role: "user", content: huge }, ...later], 30_000).length <= 30_200);
  });

  it("calibrates its estimate against what the provider counts", () => {
    const e = new TokenEstimator();
    assert.equal(e.tokens(10_000), 3000);
    e.observe(10_000, 2000);
    assert.equal(e.tokens(10_000), 2500);
    e.observe(100, 1_000_000);
    assert.equal(e.tokens(10_000), 2500, "too small to learn from");
  });

  it("knows a garbled reply", () => {
    assert.equal(isGarbled("<|im_end|><|endoftext|>"), true);
    assert.equal(isGarbled("ha".repeat(800)), true);
    assert.equal(isGarbled("�".repeat(50)), true);
    assert.equal(isGarbled("All done. The tests pass."), false);
    assert.equal(isGarbled(Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n")), false);
  });
});

describe("text helpers", () => {
  it("cuts the middle out of long text", () => {
    const r = truncateMiddle("x".repeat(100), 20);
    assert.ok(r.truncated);
    assert.match(r.text, /^x{10}\n\[\.\.\. 80 characters \(0 lines\) omitted from the middle; 100 characters in total \.\.\.\]\nx{10}$/);
  });

  it("cleans terminal output", () => {
    assert.equal(cleanTerminalOutput("\x1b[1;31mred\x1b[0m\r\nok\n"), "red\nok\n");
    assert.equal(cleanTerminalOutput("abc\b\bX\n"), "aX\n");
    assert.equal(collapseRepeatedLines("a\na\na\na\nb"), "a\n[the line above repeats 3 more times]\nb");
  });

  it("matches globs as ripgrep does", () => {
    assert.ok(globToRegExp("*.ts").test("src/deep/a.ts"));
    assert.ok(!globToRegExp("src/*.ts").test("src/deep/a.ts"));
    assert.ok(globToRegExp("src/**/*.ts").test("src/a.ts"));
    assert.ok(globToRegExp("src/**/*.ts").test("src/x/y/a.ts"));
    assert.ok(globToRegExp("*.{js,ts}").test("a.js"));
    assert.ok(globToRegExp("test_?.py").test("test_1.py"));
    assert.ok(globToRegExp("[!a]*.md").test("b.md"));
    assert.ok(!globToRegExp("[!a]*.md").test("a.md"));
  });
});

describe("durations", () => {
  it("round before they split, so 239.6 s is 4 min, not 3 min 60 s", () => {
    assert.equal(formatDuration(239_600), "4 min");
    assert.equal(formatDuration(90_000), "1 min 30 s");
    assert.equal(formatDuration(600_000), "10 min");
    assert.equal(formatDuration(59_960), "1 min");
    assert.equal(formatDuration(59_600), "59.6 s");
    assert.equal(formatDuration(999.7), "1.0 s");
    assert.equal(formatDuration(250), "250 ms");
  });
});

describe("images in the history", () => {
  const image = (n: number) => ({ mediaType: "image/png" as const, data: "A".repeat(400_000 + n), width: 1000, height: 1000 });
  const shown = (n: number): ChatMessage => ({
    role: "tool",
    toolCallId: String(n),
    name: "read",
    content: `img${n}.png: a 1000×1000 PNG image`,
    images: [image(n)],
  });

  it("count as the tokens a model bills for them, not as their base64", () => {
    const m = shown(1);
    // 1000×1000 is 1,334 tokens at 750 pixels a token, about 4,450 characters at the starting 0.3 tokens a character.
    assert.ok(messageChars(m) > 4000 && messageChars(m) < 6000, String(messageChars(m)));
    assert.ok(historyChars([m, m]) < 12_000);
  });

  it("are kept for the latest few only, older ones dropped with a note to read the file again", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "task" }, shown(1), shown(2), shown(3), shown(4)];
    assert.equal(dropOldImages(messages, 3), 1);
    const kept = messages.filter((m) => m.role === "tool" && m.images?.length).map((m) => (m as { toolCallId: string }).toolCallId);
    assert.deepEqual(kept, ["2", "3", "4"]);
    assert.match(
      String(messages[1]!.content),
      /^img1\.png: a 1000×1000 PNG image\n\[the image was dropped from the conversation to save context; read the file again to see it\]$/,
    );
    assert.equal(dropOldImages(messages, 3), 0, "nothing more to drop");
  });

  it("cost what Anthropic's high-resolution tier bills: ⌈w/28⌉ × ⌈h/28⌉ once scaled to 2576 px, at most 4784", () => {
    // The vision page's own examples; DeepSeek publishes none, and over-counting only compacts early.
    assert.equal(imageTokens(200, 200), 64);
    assert.equal(imageTokens(1000, 1000), 1296);
    assert.equal(imageTokens(1920, 1080), 2691);
    assert.equal(imageTokens(3840, 2160), 4784, "scaled to 2576×1449");
    assert.equal(imageTokens(4000, 4000), 4784, "the most an image costs");
    assert.equal(imageTokens(10, 10), 1);
  });

  it("are kept within a total size as well as a count, newest first, so a request stays far below the APIs' limits", () => {
    const big = (n: number): ChatMessage => ({
      role: "tool",
      toolCallId: String(n),
      name: "read",
      content: `img${n}.png`,
      images: [{ mediaType: "image/png", data: "A".repeat(6_000_000), width: 2000, height: 2000 }],
    });
    const messages: ChatMessage[] = [{ role: "user", content: "task" }, big(1), big(2), big(3)];
    assert.equal(dropOldImages(messages, 4, 12_000_000), 1, "two of 6 MB fit in 12 MB; the oldest goes");
    assert.deepEqual(
      messages.filter((m) => m.role === "tool" && m.images?.length).map((m) => (m as { toolCallId: string }).toolCallId),
      ["2", "3"],
    );
  });

  it("go in batches: none while no more than the most held are, then all but the newest kept at once", () => {
    // Each drop edits the history, so every request after it pays again for what follows: in a TB2 pass, one drop per
    // image past the fourth was 22% of a run's cost.
    const messages: ChatMessage[] = [{ role: "user", content: "task" }, ...Array.from({ length: 8 }, (_, i) => shown(i + 1))];
    assert.equal(dropOldImages(messages, 4, Infinity, 8), 0, "8 held: none goes");
    messages.push(shown(9));
    assert.equal(dropOldImages(messages, 4, Infinity, 8), 5, "the 9th: the oldest 5 go together");
    assert.deepEqual(
      messages.filter((m) => m.role === "tool" && m.images?.length).map((m) => (m as { toolCallId: string }).toolCallId),
      ["6", "7", "8", "9"],
    );
    assert.equal(dropOldImages(messages, 4, Infinity, 8), 0, "and none again until there are 9");
  });

  it("are never many in one request: 25 read at once leave the newest 4, under the 20 above which every image must be 3000 px or less", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "task" }, ...Array.from({ length: 25 }, (_, i) => shown(i + 1))];
    dropOldImages(messages, 4);
    assert.equal(messages.filter((m) => m.role === "tool" && m.images?.length).length, 4);
  });

  it("count those a person attached to a request with those tools showed, and show in the summarizer's transcript", () => {
    const attached: ChatMessage = {
      role: "user",
      content: "this screenshot",
      images: [{ mediaType: "image/png", data: "iVBORw0K", width: 1000, height: 1000 }],
    };
    const messages: ChatMessage[] = [attached, ...Array.from({ length: 4 }, (_, i) => shown(i + 1))];
    assert.equal(dropOldImages(messages, 4), 1, "the oldest of the five, the attached one, goes");
    assert.equal((messages[0] as { images?: unknown[] }).images, undefined);
    assert.match(String(messages[0]!.content), /dropped/);
    assert.match(renderTranscript([attached], 10_000), /USER:\nthis screenshot\n\[1 image attached\]/);
  });

  it("go when old results are pruned, and show in the summarizer's transcript as a note", () => {
    const messages: ChatMessage[] = [{ role: "user", content: "task" }, shown(1), { role: "tool", toolCallId: "x", name: "bash", content: "ok" }];
    pruneToolResults(messages, 1);
    assert.equal((messages[1] as { images?: unknown[] }).images, undefined);
    assert.match(String(messages[1]!.content), /dropped/);
    assert.match(renderTranscript([shown(2)], 10_000), /RESULT of read:\nimg2\.png: a 1000×1000 PNG image\n\[1 image\]/);
  });
});
