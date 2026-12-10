import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import type { PreparedCall } from "../src/tools/registry.ts";
import { validate } from "../src/util/schema.ts";

const registry = defaultTools();
const prepare = (name: string, args: string | Record<string, unknown>, cutOff = false): PreparedCall =>
  registry.prepare({ id: "c1", name, arguments: args }, { cutOff });
const okArgs = (p: PreparedCall): Record<string, unknown> => {
  assert.ok(p.ok, p.ok ? "" : p.error);
  return p.args;
};

describe("schema validation", () => {
  const schema = {
    type: "object" as const,
    properties: {
      n: { type: "integer" as const, minimum: 1, maximum: 10 },
      flag: { type: "boolean" as const },
      s: { type: "string" as const },
      list: { type: "array" as const, items: { type: "string" as const } },
      mode: { type: "string" as const, enum: ["a", "b"] },
    },
    required: ["s"],
    additionalProperties: false,
  };

  it("coerces what was plainly meant, and says so", () => {
    const r = validate(schema, { n: "7", flag: "true", s: 42, list: "one", mode: "A", extra: 1 });
    assert.ok(r.ok, r.errors.join("; "));
    assert.deepEqual(r.value, { n: 7, flag: true, s: "42", list: ["one"], mode: "a" });
    assert.equal(r.repairs.length, 6);
  });

  it("clamps numbers to their range and rounds whole ones", () => {
    assert.deepEqual(validate(schema, { s: "x", n: 99 }).value, { s: "x", n: 10 });
    assert.deepEqual(validate(schema, { s: "x", n: 2.6 }).value, { s: "x", n: 3 });
  });

  it("writes an object given for a string as JSON (a package.json written as an object)", () => {
    const r = validate(schema, { s: { name: "app" } });
    assert.equal((r.value as { s: string }).s, '{\n  "name": "app"\n}\n');
  });

  it("drops nulls for optional properties", () => {
    assert.deepEqual(validate(schema, { s: "x", n: null }).value, { s: "x" });
  });

  it("reports what is wrong, with where", () => {
    const r = validate(schema, { n: "many", mode: "c" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors, [
      '"n" must be a whole number, not the string "many"',
      '"mode" must be one of "a", "b", not the string "c"',
      'missing required property "s"',
    ]);
  });
});

describe("the tool registry", () => {
  it("takes a well-formed call with no repairs", () => {
    const p = prepare("bash", '{"command": "ls"}');
    assert.deepEqual(okArgs(p), { command: "ls" });
    assert.deepEqual(p.repairs, { name: false, json: false, argsObject: false, args: false, translated: false, notes: [] });
    assert.equal(p.canonicalArgs, '{"command":"ls"}');
  });

  it("repairs names: case, prefixes, other agents' names", () => {
    for (const [name, tool] of [
      ["Bash", "bash"],
      ["functions.read", "read"],
      ["default_api:write_file", "write"],
      ["run_shell_command", "bash"],
      ["str_replace", "edit"],
      ["TodoWrite", "plan"],
      ["BashOutput", "bash_output"],
      ["KillShell", "bash_kill"],
      ["search_files", "grep"],
    ] as const) {
      const p = registry.resolve(name);
      assert.equal(p?.tool.name, tool, name);
      assert.equal(p?.repaired, true);
    }
  });

  it("maps other names for parameters", () => {
    assert.deepEqual(okArgs(prepare("Read", { file_path: "a.ts", start_line: 10, end_line: 19 })), { path: "a.ts", offset: 10, limit: 10 });
    assert.deepEqual(okArgs(prepare("Edit", { filePath: "a.ts", oldString: "x", newString: "y", replaceAll: true })), {
      path: "a.ts",
      old_string: "x",
      new_string: "y",
      replace_all: true,
    });
    assert.deepEqual(okArgs(prepare("Grep", { pattern: "TODO", include: "*.py", "-i": true, output_mode: "files_with_matches" })), {
      pattern: "TODO",
      glob: "*.py",
      ignore_case: true,
      files_only: true,
    });
  });

  it("translates the text-editor tool's commands", () => {
    assert.deepEqual(okArgs(prepare("str_replace_editor", { command: "view", path: "a.py", view_range: [5, 9] })), { path: "a.py", offset: 5, limit: 5 });
    const create = prepare("str_replace_based_edit_tool", { command: "create", path: "b.py", file_text: "print(1)\n" });
    assert.ok(create.ok && create.tool.name === "write" && create.repairs.translated);
    const replace = prepare("str_replace_editor", { command: "str_replace", path: "b.py", old_str: "1", new_str: "2" });
    assert.ok(replace.ok && replace.tool.name === "edit");
    const insert = prepare("str_replace_editor", { command: "insert", path: "b.py", insert_line: 1, new_str: "x" });
    assert.ok(!insert.ok && /isn't available here/.test(insert.error));
  });

  it("repairs bash arguments: a command as a list, a timeout in milliseconds, a bare string", () => {
    assert.deepEqual(okArgs(prepare("bash", { command: ["bash", "-lc", "cd src && ls"] })), { command: "cd src && ls" });
    assert.deepEqual(okArgs(prepare("bash", { command: ["ls", "-la", "my dir"] })), { command: "ls -la 'my dir'" });
    assert.deepEqual(okArgs(prepare("bash", { command: "make", timeout: 600000 })), { command: "make", timeout: 600 });
    assert.deepEqual(okArgs(prepare("bash", { command: "make", timeout: 120000 })), { command: "make", timeout: 120 });
    // Seconds above the maximum are seconds, clamped: not milliseconds.
    assert.deepEqual(okArgs(prepare("bash", { command: "make", timeout: 5400 })), { command: "make", timeout: 3600 });
    assert.deepEqual(okArgs(prepare("bash", '"ls -la"')), { command: "ls -la" });
  });

  it("reads plans written loosely", () => {
    assert.deepEqual(okArgs(prepare("TodoWrite", { todos: [{ content: "a", status: "done", activeForm: "doing a" }, "b"] })), {
      items: [
        { text: "a", status: "completed" },
        { text: "b", status: "pending" },
      ],
    });
    assert.deepEqual(okArgs(prepare("plan", { items: "- [x] explore\n- [ ] fix\n- [>] test" })), {
      items: [
        { text: "explore", status: "completed" },
        { text: "fix", status: "pending" },
        { text: "test", status: "in_progress" },
      ],
    });
  });

  it("refuses with a precise error what it can't repair", () => {
    const unknown = prepare("python", { code: "print(1)" });
    assert.ok(!unknown.ok && unknown.kind === "unknown_tool");
    assert.match(unknown.ok ? "" : unknown.error, /no tool named "python".*write it to a file and run it with bash/);
    const bad = prepare("bash", "{)");
    assert.ok(!bad.ok && bad.kind === "bad_json");
    assert.match(bad.ok ? "" : bad.error, /aren't valid JSON/);
    assert.match(bad.canonicalArgs, /_invalid_arguments/);
    const cut = prepare("write", '{"path": "a.txt", "content": "half a fi');
    assert.ok(!cut.ok && cut.kind === "truncated");
    assert.match(cut.ok ? "" : cut.error, /cat >> file/);
    const closedByLimit = prepare("bash", '{"command": "ls"', true);
    assert.ok(!closedByLimit.ok && closedByLimit.kind === "truncated", "a call cut off by the output limit isn't run even if it could be closed");
    const missing = prepare("write", { path: "a.txt" });
    assert.ok(!missing.ok && missing.kind === "schema");
    assert.match(missing.ok ? "" : missing.error, /missing required property "content"\. write takes: path \(string, required\), content \(string, required\)/);
  });

  it("closes an object a model forgot to close, when nothing was cut off", () => {
    const p = prepare("bash", '{"command": "ls -la"');
    assert.deepEqual(okArgs(p), { command: "ls -la" });
    assert.ok(p.repairs.json);
  });
});
