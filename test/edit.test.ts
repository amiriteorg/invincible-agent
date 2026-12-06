import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEdit, closestLines, snippetAround } from "../src/tools/edit-apply.ts";

const FILE = ["def add(a, b):", "    return a + b", "", "def sub(a, b):", "    return a - b", "", "print(add(1, 2))", ""].join("\n");

describe("applyEdit", () => {
  it("replaces an exact, unique match", () => {
    const r = applyEdit(FILE, "    return a - b", "    return a - b - 0");
    assert.ok(r.ok);
    assert.equal(r.count, 1);
    assert.deepEqual(r.lines, [5]);
    assert.equal(r.how, null);
    assert.match(r.text, /return a - b - 0/);
  });

  it("refuses a match found more than once, saying where", () => {
    const r = applyEdit(FILE, "(a, b):", "(x, y):");
    assert.ok(!r.ok);
    assert.match(r.error, /2 times, at lines 1, 4\. Include more of the surrounding lines/);
  });

  it("replaces every match with replace_all", () => {
    const r = applyEdit(FILE, "(a, b):", "(x, y):", true);
    assert.ok(r.ok);
    assert.equal(r.count, 2);
    assert.deepEqual(r.lines, [1, 4]);
  });

  it("takes out line numbers copied from read", () => {
    const r = applyEdit(FILE, "     4\tdef sub(a, b):\n     5\t    return a - b", "     4\tdef sub(a, b):\n     5\t    return b - a");
    assert.ok(r.ok);
    assert.match(r.how ?? "", /line numbers/);
    assert.match(r.text, /return b - a/);
    assert.doesNotMatch(r.text, /\t/);
  });

  it("matches whole lines ignoring whitespace when that finds one place, and re-indents", () => {
    const r = applyEdit(FILE, "def sub(a,  b):\nreturn a - b\n", "def sub(a, b):\n    return a - b  # checked\n");
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(r.how, "matched ignoring differences in whitespace");
    assert.match(r.text, /^def sub\(a, b\):\n {4}return a - b {2}# checked\n\nprint/m);
    // Re-indented: old_string given without the block's indentation.
    const nested = "class A:\n    def f(self):\n        return 1\n";
    const r2 = applyEdit(nested, "def f(self):\n    return 1", "def f(self):\n    return 2");
    assert.ok(r2.ok, r2.ok ? "" : r2.error);
    assert.equal(r2.text, "class A:\n    def f(self):\n        return 2\n");
  });

  it("forgives typographic quotes", () => {
    const r = applyEdit('msg = "it\'s here"\n', "msg = \u201Cit\u2019s here\u201D", 'msg = "gone"');
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(r.text, 'msg = "gone"\n');
  });

  it("keeps CRLF line endings", () => {
    const r = applyEdit("a\r\nb\r\nc\r\n", "b\nc", "B\nC");
    assert.ok(r.ok);
    assert.equal(r.text, "a\r\nB\r\nC\r\n");
  });

  it("says when old_string isn't there, with the closest lines and their numbers", () => {
    const r = applyEdit(FILE, "def sub(x, y):\n    return x - y", "nope");
    assert.ok(!r.ok);
    assert.match(r.error, /old_string was not found/);
    assert.match(r.error, /The lines most like it:\n(?:.*\n)*\s+4\tdef sub\(a, b\):\n\s+5\t {4}return a - b/);
  });

  it("says when the change seems made already", () => {
    const r = applyEdit(FILE, "return a * b", "return a + b");
    assert.ok(!r.ok);
    assert.match(r.error, /new_string is already in the file, at line 2/);
  });

  it("refuses empty or identical strings", () => {
    assert.match((applyEdit(FILE, "", "x") as { error: string }).error, /old_string is empty/);
    assert.match((applyEdit(FILE, "x", "x") as { error: string }).error, /the same/);
  });

  it("shows the lines around a change", () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    assert.equal(snippetAround(text, 10, 1).split("\n").length, 7);
    assert.match(snippetAround(text, 10, 1), /^\s+7\tline 7/);
    assert.equal(closestLines("", "x"), "");
  });
});
