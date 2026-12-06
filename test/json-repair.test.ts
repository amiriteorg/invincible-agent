import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LooseJsonError, parseLooseJson } from "../src/util/json-repair.ts";

const value = (text: string): unknown => parseLooseJson(text).value;

describe("parseLooseJson", () => {
  it("takes strict JSON as is, with no repairs", () => {
    const r = parseLooseJson('{"command": "ls -la", "n": 2}');
    assert.deepEqual(r.value, { command: "ls -la", n: 2 });
    assert.deepEqual(r.repairs, []);
    assert.equal(r.truncated, false);
  });

  it("reads empty arguments as {}", () => {
    assert.deepEqual(value(""), {});
    assert.deepEqual(value("   "), {});
  });

  it("removes trailing and doubled commas", () => {
    assert.deepEqual(value('{"a": 1,}'), { a: 1 });
    assert.deepEqual(value('{"a": [1, 2,],}'), { a: [1, 2] });
    assert.deepEqual(value('{"a": 1,, "b": 2}'), { a: 1, b: 2 });
  });

  it("reads single quotes, unquoted keys and Python literals", () => {
    assert.deepEqual(value("{'command': 'echo \"hi\"'}"), { command: 'echo "hi"' });
    assert.deepEqual(value("{path: 'a.txt', replace_all: True, x: None}"), { path: "a.txt", replace_all: true, x: null });
  });

  it("keeps raw newlines and tabs inside strings", () => {
    const r = parseLooseJson('{"content": "line 1\nline 2\tend"}');
    assert.deepEqual(r.value, { content: "line 1\nline 2\tend" });
    assert.ok(r.repairs.some((x) => /control characters/.test(x)));
  });

  it("keeps escapes JSON doesn't have, as the model meant them", () => {
    assert.deepEqual(value('{"pattern": "\\d+\\s*"}'), { pattern: "\\d+\\s*" });
  });

  it("keeps an unescaped quote that can't be the end of the string", () => {
    assert.deepEqual(value('{"command": "echo "hello world" > f.txt"}'), { command: 'echo "hello world" > f.txt' });
  });

  it("inserts a missing comma between members on separate lines", () => {
    assert.deepEqual(value('{"a": "x"\n "b": "y"}'), { a: "x", b: "y" });
  });

  it("closes an object or array that was never closed", () => {
    const r = parseLooseJson('{"command": "ls", "args": [1, 2');
    assert.deepEqual(r.value, { command: "ls", args: [1, 2] });
    assert.equal(r.truncated, true);
    assert.equal(r.endedInString, false);
  });

  it("flags input that ended inside a string", () => {
    const r = parseLooseJson('{"path": "a.py", "content": "def f():\n    return');
    assert.equal(r.truncated, true);
    assert.equal(r.endedInString, true);
  });

  it("removes a code fence, comments, and text around the value", () => {
    assert.deepEqual(value('```json\n{"a": 1}\n```'), { a: 1 });
    assert.deepEqual(value('{"a": 1, // the count\n "b": /* two */ 2}'), { a: 1, b: 2 });
    assert.deepEqual(value('arguments: {"a": 1} thanks'), { a: 1 });
  });

  it("decodes arguments that were JSON-encoded twice", () => {
    const r = parseLooseJson(JSON.stringify(JSON.stringify({ command: "ls" })));
    assert.deepEqual(r.value, { command: "ls" });
    assert.ok(r.repairs.some((x) => /JSON-encoded string/.test(x)));
  });

  it("reads numbers JSON doesn't allow", () => {
    assert.deepEqual(value("{a: +1, b: .5, c: 2.}"), { a: 1, b: 0.5, c: 2 });
  });

  it("throws on what can't be read", () => {
    assert.throws(() => parseLooseJson("{)"), LooseJsonError);
    assert.throws(() => parseLooseJson('{"a": 1 ; "b": 2}'), LooseJsonError);
  });

  it("doesn't loop or blow the stack on deep or odd input", () => {
    assert.throws(() => parseLooseJson("[".repeat(500)), LooseJsonError);
    assert.deepEqual(value("[[[[1]]]]"), [[[[1]]]]);
  });
});
