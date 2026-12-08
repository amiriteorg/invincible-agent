/**
 * The syntax check after an edit: write, edit and apply_patch on a real folder, through the registry as the loop calls
 * them. Python's own parser (python3), JSON.parse, node --check, and bash -n or sh -n.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type PermissionGate, type ToolContext, type ToolResult } from "../src/tools/types.ts";
import { tempDir } from "./helpers/run.ts";

const registry = defaultTools();
let dir: ReturnType<typeof tempDir>;
let shell: ShellSession;

function context(): ToolContext {
  const allowAll: PermissionGate = { ask: async (kind) => kind !== "outside" };
  return {
    root: dir.path,
    allowOutside: false,
    shell,
    files: localFiles,
    permissions: allowAll,
    state: newWorkState(),
    signal: new AbortController().signal,
    callId: "t1",
  };
}

async function call(name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const p = registry.prepare({ id: "t1", name, arguments: JSON.stringify(args) });
  if (!p.ok) return { content: p.error, isError: true };
  return p.tool.run(p.args, ctx);
}

const file = (name: string, text: string): void => writeFileSync(join(dir.path, name), text);
const SAID = /Syntax check/;

before(() => {
  dir = tempDir();
  shell = new ShellSession({ cwd: dir.path });
});
after(async () => {
  await shell.dispose();
  dir.cleanup();
});

describe("the syntax check after an edit", () => {
  it("says when an edit leaves a Python file that doesn't parse, with the line, and when it parses again", async () => {
    const ctx = context();
    file("calc.py", "def add(a, b):\n    return a + b\n");
    const broke = await call("edit", { path: "calc.py", old_string: "return a + b", new_string: "return a +" }, ctx);
    assert.equal(broke.isError, false, "the edit itself was made");
    assert.match(broke.content, /^Edited calc\.py: 1 replacement at line 2\./);
    assert.match(broke.content, /\nSyntax check: calc\.py no longer parses \(python3 \d+\.\d+[^)]*\): line 2, column \d+: .+\n +2 \| return a \+$/);
    assert.equal(broke.syntaxErrors, 1);
    const fixed = await call("edit", { path: "calc.py", old_string: "return a +", new_string: "return a + b" }, ctx);
    assert.match(fixed.content, /\nSyntax check: calc\.py parses again\.$/);
    assert.equal(fixed.syntaxErrors ?? 0, 0);
    const clean = await call("edit", { path: "calc.py", old_string: "return a + b", new_string: "return b + a" }, ctx);
    assert.doesNotMatch(clean.content, SAID, "a file that parses is said nothing about");
  });

  it("says it again while a file it said doesn't parse still doesn't", async () => {
    const ctx = context();
    file("again.py", "x = 1\n");
    const first = await call("edit", { path: "again.py", old_string: "x = 1", new_string: "x = (1" }, ctx);
    assert.match(first.content, /Syntax check: again\.py no longer parses/);
    const second = await call("edit", { path: "again.py", old_string: "x = (1", new_string: "x = [(1" }, ctx);
    assert.match(second.content, /Syntax check: again\.py still doesn't parse \(python3 /);
    assert.equal(second.syntaxErrors, 1);
  });

  it("doesn't blame an edit for a file that didn't parse before it (a template, another dialect)", async () => {
    const ctx = context();
    file("tmpl.py", "def {{ name }}():\n    return 1\n# end\n");
    const r = await call("edit", { path: "tmpl.py", old_string: "# end", new_string: "# the end" }, ctx);
    assert.equal(r.isError, false);
    assert.doesNotMatch(r.content, SAID);
    assert.equal(r.syntaxErrors, undefined);
  });

  it("checks JSON, but not files with comments by name (tsconfig.json) nor a byte-order mark", async () => {
    const ctx = context();
    const bad = await call("write", { path: "data.json", content: '{\n  "a": 1,\n}\n' }, ctx);
    assert.match(bad.content, /^Created data\.json \(3 lines, \d+ bytes\)\.\nSyntax check: data\.json doesn't parse \(JSON\): line 3, column 1: .+\n +3 \| }$/);
    const tsconfig = await call("write", { path: "tsconfig.json", content: '{\n  // strict\n  "compilerOptions": { "strict": true },\n}\n' }, ctx);
    assert.doesNotMatch(tsconfig.content, SAID);
    const bom = await call("write", { path: "bom.json", content: '﻿{"a": 1}\n' }, ctx);
    assert.doesNotMatch(bom.content, SAID);
  });

  it("checks JavaScript as a module or a script, as Node would load it, and leaves a new .js file alone (JSX)", async () => {
    const ctx = context();
    file("lib.js", "module.exports = function f() {\n  return 1;\n};\n");
    const cjs = await call("edit", { path: "lib.js", old_string: "  return 1;\n};", new_string: "  return 1;\n;" }, ctx);
    assert.match(cjs.content, /Syntax check: lib\.js no longer parses \(node --check\): line \d+(, column \d+)?: SyntaxError: /);
    file("esm.js", 'import { readFileSync } from "node:fs";\nexport const x = 1;\n');
    const fine = await call("edit", { path: "esm.js", old_string: "x = 1", new_string: "x = 2" }, ctx);
    assert.doesNotMatch(fine.content, SAID, "an ES module isn't a script with a syntax error");
    const esm = await call("edit", { path: "esm.js", old_string: "x = 2", new_string: "x = " }, ctx);
    assert.match(esm.content, /Syntax check: esm\.js no longer parses \(node --check\): line 2(, column \d+)?: SyntaxError: /);
    const mjs = await call("write", { path: "m.mjs", content: "export const y = {;\n" }, ctx);
    assert.match(mjs.content, /Syntax check: m\.mjs doesn't parse \(node --check\): line 1/);
    const jsx = await call("write", { path: "App.js", content: "export const App = () => <div>hi</div>;\n" }, ctx);
    assert.doesNotMatch(jsx.content, SAID);
  });

  it("checks shell scripts with the shell their first line names, and not other shells", async () => {
    const ctx = context();
    file("run.sh", "#!/bin/bash\nif true; then\n  echo hi\nfi\n");
    const bash = await call("edit", { path: "run.sh", old_string: "  echo hi\nfi\n", new_string: "  echo hi\n" }, ctx);
    assert.match(bash.content, /Syntax check: run\.sh no longer parses \(bash -n\): line \d+: .*(syntax error|unexpected)/);
    const sh = await call("write", { path: "deploy", content: "#!/bin/sh\nif true; then\n  echo hi\n" }, ctx);
    assert.match(sh.content, /Syntax check: deploy doesn't parse \(sh -n\): line \d+: /);
    const zsh = await call("write", { path: "z.sh", content: "#!/usr/bin/env zsh\nfor f (*.txt) echo $f\n" }, ctx);
    assert.doesNotMatch(zsh.content, SAID);
  });

  it("checks each file a patch changes, and counts the ones it left that don't parse", async () => {
    const ctx = context();
    file("p1.py", "a = 1\n");
    file("p2.json", '{"a": 1}\n');
    file("p3.py", "b = 2\n");
    const patch = [
      "*** Begin Patch",
      "*** Update File: p1.py",
      "@@",
      "-a = 1",
      "+a = (1",
      "*** Update File: p2.json",
      "@@",
      '-{"a": 1}',
      '+{"a": 1,}',
      "*** Update File: p3.py",
      "@@",
      "-b = 2",
      "+b = 3",
      "*** End Patch",
    ].join("\n");
    const r = await call("apply_patch", { input: patch }, ctx);
    assert.equal(r.isError, false);
    assert.match(r.content, /\nSyntax check: p1\.py no longer parses \(python3 /);
    assert.match(r.content, /\nSyntax check: p2\.json no longer parses \(JSON\): line 1/);
    assert.doesNotMatch(r.content, /p3\.py (no longer|doesn't) parse/);
    assert.equal(r.syntaxErrors, 2);
  });

  it("checks nothing when the run turns it off (INVINCIBLE_AGENT_SYNTAX_CHECK=off)", async () => {
    const ctx: ToolContext = { ...context(), syntaxCheck: false };
    file("off.py", "x = 1\n");
    const r = await call("edit", { path: "off.py", old_string: "x = 1", new_string: "x = (1" }, ctx);
    assert.equal(r.isError, false);
    assert.doesNotMatch(r.content, SAID);
    assert.equal(r.syntaxErrors, undefined);
    assert.equal(ctx.state.syntaxBroken.size, 0, "nothing kept to say later");
  });

  it("says nothing of files it has no parser for, or when the parser isn't installed", async () => {
    const ctx = context();
    const ts = await call("write", { path: "a.ts", content: "const x: = 1;\n" }, ctx);
    assert.doesNotMatch(ts.content, SAID);
    const txt = await call("write", { path: "notes.txt", content: "if (\n" }, ctx);
    assert.doesNotMatch(txt.content, SAID);
    file("nopy.py", "x = 1\n");
    const saved = process.env.PATH;
    process.env.PATH = join(dir.path, "no-such-folder");
    try {
      const r = await call("edit", { path: "nopy.py", old_string: "x = 1", new_string: "x = (1" }, ctx);
      assert.equal(r.isError, false);
      assert.doesNotMatch(r.content, SAID, "no python3 on PATH: nothing to say");
    } finally {
      process.env.PATH = saved;
    }
  });
});
