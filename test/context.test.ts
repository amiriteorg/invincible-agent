import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isGarbled, keepFrom, pruneToolResults, renderTranscript, TokenEstimator } from "../src/agent/context.ts";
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
