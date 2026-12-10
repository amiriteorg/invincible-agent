import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { extractTextToolCalls } from "../src/util/textcalls.ts";

const registry = defaultTools();
const extract = (text: string) => extractTextToolCalls(text, registry.isTool);

describe("tool calls written as text", () => {
  it("reads <tool_call> JSON (Hermes, Qwen)", () => {
    const r = extract('I will list files.\n<tool_call>\n{"name": "bash", "arguments": {"command": "ls"}}\n</tool_call>');
    assert.deepEqual(r.calls, [{ name: "bash", arguments: { command: "ls" } }]);
    assert.equal(r.text, "I will list files.");
  });

  it("reads Qwen3-Coder's <function=…> XML", () => {
    const r = extract(
      "<tool_call>\n<function=edit>\n<parameter=path>\na.py\n</parameter>\n<parameter=old_string>\nx = 1\n</parameter>\n<parameter=new_string>\nx = 2\n</parameter>\n</function>\n</tool_call>",
    );
    assert.deepEqual(r.calls, [{ name: "edit", arguments: { path: "a.py", old_string: "x = 1", new_string: "x = 2" } }]);
    assert.equal(r.text, "");
  });

  it("reads GLM's <arg_key>/<arg_value> pairs", () => {
    const r = extract(
      "<tool_call>read\n<arg_key>path</arg_key>\n<arg_value>src/a.ts</arg_value>\n<arg_key>limit</arg_key>\n<arg_value>20</arg_value>\n</tool_call>",
    );
    assert.deepEqual(r.calls, [{ name: "read", arguments: { path: "src/a.ts", limit: "20" } }]);
  });

  it("reads <invoke> XML inside <function_calls>", () => {
    const r = extract('Running it.\n<function_calls>\n<invoke name="bash">\n<parameter name="command">npm test</parameter>\n</invoke>\n</function_calls>');
    assert.deepEqual(r.calls, [{ name: "bash", arguments: { command: "npm test" } }]);
    assert.equal(r.text, "Running it.");
  });

  it("reads Kimi's and DeepSeek's tool-call tokens", () => {
    const kimi = extract(
      '<|tool_calls_section_begin|><|tool_call_begin|>functions.bash:0<|tool_call_argument_begin|>{"command": "pwd"}<|tool_call_end|><|tool_calls_section_end|>',
    );
    assert.deepEqual(kimi.calls, [{ name: "bash", arguments: '{"command": "pwd"}' }]);
    assert.equal(kimi.text, "");
    const v3 = extract(
      '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read\n```json\n{"path": "a.txt"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>',
    );
    assert.deepEqual(v3.calls, [{ name: "read", arguments: '{"path": "a.txt"}' }]);
    const v31 = extract('<｜tool▁call▁begin｜>glob<｜tool▁sep｜>{"pattern": "*.ts"}<｜tool▁call▁end｜>');
    assert.deepEqual(v31.calls, [{ name: "glob", arguments: '{"pattern": "*.ts"}' }]);
  });

  it("reads Mistral's [TOOL_CALLS] and Llama's <|python_tag|>", () => {
    assert.deepEqual(extract('[TOOL_CALLS][{"name": "bash", "arguments": {"command": "ls"}}]').calls, [{ name: "bash", arguments: { command: "ls" } }]);
    assert.deepEqual(extract('[TOOL_CALLS]read[ARGS]{"path": "x"}').calls, [{ name: "read", arguments: '{"path": "x"}' }]);
    assert.deepEqual(extract('<|python_tag|>{"name": "bash", "parameters": {"command": "ls"}}<|eom_id|>').calls, [
      { name: "bash", arguments: { command: "ls" } },
    ]);
  });

  it("reads JSON code blocks and bare JSON shaped like calls", () => {
    assert.deepEqual(extract('Let me check:\n```json\n{"tool": "grep", "pattern": "TODO"}\n```').calls, [{ name: "grep", arguments: { pattern: "TODO" } }]);
    assert.deepEqual(extract('{"type": "function", "function": {"name": "bash", "arguments": "{\\"command\\": \\"ls\\"}"}}').calls, [
      { name: "bash", arguments: '{"command": "ls"}' },
    ]);
    assert.deepEqual(extract('[{"name": "read", "input": {"path": "a"}}, {"name": "read", "input": {"path": "b"}}]').calls.length, 2);
  });

  it("reads a tool's own tag with parameter tags", () => {
    assert.deepEqual(extract("<bash>\n<command>make test</command>\n</bash>").calls, [{ name: "bash", arguments: { command: "make test" } }]);
  });

  it("leaves prose, and JSON that isn't a call to our tools, alone", () => {
    for (const text of [
      'The config looks like this:\n```json\n{"name": "my-app", "version": "1.0.0"}\n```',
      '{"name": "launch_rockets", "arguments": {}}',
      "All done: the tests pass.",
      "<div><p>html</p></div>",
    ]) {
      const r = extract(text);
      assert.equal(r.calls.length, 0, text);
      assert.equal(r.text, text);
    }
  });
});
