/**
 * Patches, pure: the *** Begin Patch format and unified diffs read as the same changes, changes found by their lines,
 * and apply_patch typed as a command.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { applyHunks, isUnifiedDiff, parsePatch, patchInCommand, PatchError, type Hunk } from "../src/tools/patch-apply.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type ToolContext, type ToolResult } from "../src/tools/types.ts";
import { tempDir } from "./helpers/run.ts";

const hunk = (old: string[], next: string[], extra: Partial<Hunk> = {}): Hunk => ({ anchor: null, old, next, atEnd: false, ...extra });

describe("a patch", () => {
  it("reads the *** Begin Patch format: files added, updated (and moved), deleted, changes with their anchors", () => {
    const parsed = parsePatch(
      [
        "*** Begin Patch",
        "*** Add File: src/new.py",
        "+def hello():",
        "+    return 1",
        "*** Update File: src/app.py",
        "*** Move to: src/main.py",
        "@@ def run():",
        "     setup()",
        "-    go(1)",
        "+    go(2)",
        "",
        "@@",
        " last = True",
        "+done()",
        "*** End of File",
        "*** Delete File: old.txt",
        "*** End Patch",
      ].join("\n"),
    );
    assert.equal(parsed.format, "patch");
    assert.deepEqual(parsed.ops, [
      { type: "add", path: "src/new.py", lines: ["def hello():", "    return 1"] },
      {
        type: "update",
        path: "src/app.py",
        moveTo: "src/main.py",
        hunks: [
          { anchor: "def run():", old: ["    setup()", "    go(1)"], next: ["    setup()", "    go(2)"], atEnd: false },
          { anchor: null, old: ["last = True"], next: ["last = True", "done()"], atEnd: true },
        ],
      },
      { type: "delete", path: "old.txt" },
    ]);
  });

  it("takes it inside a code fence, or without its Begin and End lines", () => {
    const update = "*** Update File: a.txt\n@@\n-one\n+two";
    const expected = [{ type: "update", path: "a.txt", moveTo: null, hunks: [hunk(["one"], ["two"])] }];
    assert.deepEqual(parsePatch(update).ops, expected);
    assert.deepEqual(parsePatch(`\`\`\`diff\n*** Begin Patch\n${update}\n*** End Patch\n\`\`\``).ops, expected);
  });

  it("reads a unified diff as the same changes, its line numbers not needed", () => {
    const parsed = parsePatch(
      [
        "diff --git a/src/app.py b/src/app.py",
        "index 1234567..89abcde 100644",
        "--- a/src/app.py",
        "+++ b/src/app.py",
        "@@ -10,3 +10,3 @@ def run():",
        "     setup()",
        "-    go(1)",
        "+    go(2)",
        "\\ No newline at end of file",
        "--- /dev/null",
        "+++ b/notes.md",
        "@@ -0,0 +1,2 @@",
        "+# Notes",
        "+first",
        "--- a/gone.txt",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-bye",
        "--- a/x.txt",
        "+++ b/y.txt",
        "@@ -1 +1 @@",
        "-x",
        "+y",
      ].join("\n"),
    );
    assert.equal(parsed.format, "diff");
    assert.deepEqual(parsed.ops, [
      { type: "update", path: "src/app.py", moveTo: null, hunks: [hunk(["    setup()", "    go(1)"], ["    setup()", "    go(2)"])] },
      { type: "add", path: "notes.md", lines: ["# Notes", "first"] },
      { type: "delete", path: "gone.txt" },
      { type: "update", path: "x.txt", moveTo: "y.txt", hunks: [hunk(["x"], ["y"])] },
    ]);
    assert.equal(isUnifiedDiff("*** Begin Patch\n*** Update File: a\n--- x\n+++ y"), false, "a patch that happens to contain such lines");
  });

  it("says what is wrong with one it can't read, and what one looks like", () => {
    const refused = (text: string, message: RegExp): void => {
      assert.throws(
        () => parsePatch(text),
        (error: Error) => error instanceof PatchError && message.test(error.message),
        text,
      );
    };
    refused("*** Begin Patch\n-one\n+two\n*** End Patch", /^No file named: a patch names each file it changes/);
    refused("*** Begin Patch\nstray\n*** Update File: a\n@@\n-x\n+y\n*** End Patch", /must name a file first/);
    refused("*** Begin Patch\n*** Delete File: a\nstray\n*** End Patch", /takes no lines after it/);
    refused("*** Begin Patch\n*** Update File: a\n*** End Patch", /has no changes/);
    refused("*** Begin Patch\n*** Add File: a\n+x\n*** Move to: b\n*** End Patch", /belongs right after an "\*\*\* Update File:" line/);
    refused("just some text", /^No file named[\s\S]*A patch looks like:\n\*\*\* Begin Patch\n\*\*\* Update File: path\/to\/file/);
  });
});

describe("a patch's changes", () => {
  const file = ["def run():", "    setup()", "    go(1)", "", "def stop():", "    go(1)", "    halt()", ""].join("\n");

  it("are found in order and made, the file's line endings and last newline kept", () => {
    const applied = applyHunks(
      file,
      [hunk(["    setup()", "    go(1)"], ["    setup()", "    go(2)"]), hunk(["    go(1)", "    halt()"], ["    halt()"])],
      "a.py",
    );
    assert.ok(applied.ok);
    assert.equal(applied.text, ["def run():", "    setup()", "    go(2)", "", "def stop():", "    halt()", ""].join("\n"));
    assert.deepEqual(applied.lines, [3, 6], "where each change is, past the lines it keeps first");
    assert.deepEqual(applied.how, []);
    const crlf = applyHunks("a\r\nb\r\n", [hunk(["b"], ["c"])], "w.txt");
    assert.ok(crlf.ok);
    assert.equal(crlf.text, "a\r\nc\r\n");
    const noNewline = applyHunks("a\nb", [hunk(["b"], ["c"])], "n.txt");
    assert.ok(noNewline.ok);
    assert.equal(noNewline.text, "a\nc");
  });

  it("go after their anchor, so the same lines in two places are told apart", () => {
    const applied = applyHunks(file, [hunk(["    go(1)"], ["    go(3)"], { anchor: "def stop():" })], "a.py");
    assert.ok(applied.ok);
    assert.equal(applied.text.split("\n")[5], "    go(3)", "the second go(1), after def stop()");
    assert.equal(applied.text.split("\n")[2], "    go(1)");
  });

  it("are found with whitespace, quotes and dashes forgiven, and say so", () => {
    const applied = applyHunks("say(“hi”)  \n  x = 1\n", [hunk(['say("hi")', "x = 1"], ['say("bye")', "x = 2"])], "q.py");
    assert.ok(applied.ok);
    assert.equal(applied.text, 'say("bye")\nx = 2\n');
    assert.deepEqual(applied.how, ["the first change: whitespace, quotes and dashes ignored"]);
  });

  it("are found before the one they should follow, when they are there once, and at the end when they end the file", () => {
    const outOfOrder = applyHunks(file, [hunk(["    halt()"], ["    halt(now=True)"]), hunk(["    setup()"], ["    prepare()"])], "a.py");
    assert.ok(outOfOrder.ok);
    assert.match(outOfOrder.how.join(";"), /the second change: before the change it should follow/);
    const atEnd = applyHunks("x\ny\nx\n", [hunk(["x"], ["z"], { atEnd: true })], "e.txt");
    assert.ok(atEnd.ok);
    assert.equal(atEnd.text, "x\ny\nz\n");
  });

  it("put lines in after their anchor, or at the end, when they keep none", () => {
    const after = applyHunks("import a\n\nrun()\n", [hunk([], ["import b"], { anchor: "import a" })], "i.py");
    assert.ok(after.ok);
    assert.equal(after.text, "import a\nimport b\n\nrun()\n");
    const appended = applyHunks("a\n", [hunk([], ["b"])], "x.txt");
    assert.ok(appended.ok);
    assert.equal(appended.text, "a\nb\n");
  });

  it("that don't fit change nothing, and say which, with the lines most like them", () => {
    const refused = applyHunks(file, [hunk(["    setup()"], ["    begin()"]), hunk(["    go(42)", "    halt()"], ["    halt()"])], "a.py");
    assert.equal(refused.ok, false);
    if (refused.ok) return;
    assert.match(
      refused.error,
      /^a\.py: the second change didn't fit: these lines \(kept and taken out\) weren't found:\n {2} {4}go\(42\)\n {2} {4}halt\(\)\n/,
    );
    assert.match(refused.error, /The lines most like them:\n[\s\S]*6\t {4}go\(1\)\n {5}7\t {4}halt\(\)/);
    assert.match(refused.error, /Nothing was changed\./);
  });
});

describe("apply_patch typed as a command", () => {
  const patch = "*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+two\n*** End Patch";

  it("is read from a here-document or a quoted argument, after a cd too", () => {
    for (const command of [
      `apply_patch <<'EOF'\n${patch}\nEOF`,
      `apply_patch <<"PATCH"\n${patch}\nPATCH\n`,
      `apply_patch <<EOF\n${patch}\nEOF`,
      `apply_patch '${patch}'`,
    ]) {
      assert.deepEqual(patchInCommand(command), { text: patch, cd: null }, command);
    }
    assert.deepEqual(patchInCommand(`cd "my dir" && apply_patch <<'EOF'\n${patch}\nEOF`), { text: patch, cd: "my dir" });
  });

  it("is only that: other commands, and apply_patch without a patch, run as they are", () => {
    assert.equal(patchInCommand("git apply fix.patch"), null);
    assert.equal(patchInCommand("apply_patch --help"), null);
    assert.equal(patchInCommand(`echo '${patch}'`), null);
    assert.equal(patchInCommand(`apply_patch <<'EOF'\nnot a patch\nEOF`), null);
  });
});

describe("the apply_patch tool", () => {
  const registry = defaultTools();
  let dir: ReturnType<typeof tempDir>;
  let shell: ShellSession;
  before(() => {
    dir = tempDir();
    shell = new ShellSession({ cwd: dir.path });
  });
  after(async () => {
    await shell.dispose();
    dir.cleanup();
  });

  /** A fresh folder with a few files, and a context whose permission gate says what it was asked. */
  const setUp = (name: string, decline: string | null = null): { root: string; asked: string[]; ctx: ToolContext; read: (f: string) => string | null } => {
    const root = join(dir.path, name);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "app.py"), "def run():\n    setup()\n    go(1)\n\ndef stop():\n    halt()\n");
    writeFileSync(join(root, "old.txt"), "bye\n");
    writeFileSync(join(root, "keep.txt"), "x\n");
    const asked: string[] = [];
    const ctx: ToolContext = {
      root,
      allowOutside: false,
      shell,
      files: localFiles,
      permissions: {
        ask: async (kind, request) => {
          asked.push(`${kind}: ${request.title}`);
          return kind === "edit" && request.title !== decline;
        },
      },
      state: newWorkState(),
      signal: new AbortController().signal,
      callId: "p1",
    };
    const read = (f: string): string | null => (existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : null);
    return { root, asked, ctx, read };
  };
  const call = async (name: string, args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
    const p = registry.prepare({ id: "p1", name, arguments: JSON.stringify(args) });
    if (!p.ok) return { content: p.error, isError: true };
    return p.tool.run(p.args, ctx);
  };
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/app.py",
    "@@ def run():",
    "     setup()",
    "-    go(1)",
    "+    go(2)",
    "@@ def stop():",
    "-    halt()",
    "+    halt(now=True)",
    "*** Add File: src/new.py",
    "+NEW = 1",
    "*** Delete File: old.txt",
    "*** Update File: keep.txt",
    "*** Move to: kept.txt",
    "@@",
    "-x",
    "+y",
    "*** End Patch",
  ].join("\n");

  it("changes several files in one call, asking about each, and says what it did", async () => {
    const { asked, ctx, read } = setUp("several");
    const result = await call("apply_patch", { input: patch }, ctx);
    assert.equal(result.isError, false, result.content);
    assert.equal(read("src/app.py"), "def run():\n    setup()\n    go(2)\n\ndef stop():\n    halt(now=True)\n");
    assert.equal(read("src/new.py"), "NEW = 1\n");
    assert.equal(read("old.txt"), null);
    assert.equal(read("keep.txt"), null);
    assert.equal(read("kept.txt"), "y\n");
    assert.match(
      result.content,
      /^Patched: updated src\/app\.py \(2 changes, at lines 3, 6\); added src\/new\.py \(1 line\); deleted old\.txt; moved keep\.txt to kept\.txt \(1 change, at line 1\)\.$/,
    );
    assert.deepEqual(asked, ["edit: Update src/app.py", "edit: Add src/new.py", "edit: Delete old.txt", "edit: Move keep.txt to kept.txt"]);
    assert.equal(result.diffs?.length, 4, "a diff for each file, for the client");
    assert.deepEqual([...ctx.state.editedSinceRun].sort(), ["keep.txt", "kept.txt", "old.txt", "src/app.py", "src/new.py"]);
  });

  it("changes nothing when any part of it doesn't fit, or isn't allowed", async () => {
    const misfit = setUp("misfit");
    const broken = patch.replace("-    halt()", "-    halt(42)");
    const refused = await call("apply_patch", { input: broken }, misfit.ctx);
    assert.equal(refused.isError, true);
    assert.match(refused.content, /^src\/app\.py: the second change didn't fit/);
    assert.equal(misfit.read("src/new.py"), null, "the file the patch adds after it isn't made either");
    assert.equal(misfit.read("old.txt"), "bye\n");
    assert.deepEqual(misfit.asked, [], "nothing asked about before it all fits");

    const declined = setUp("declined", "Delete old.txt");
    const result = await call("apply_patch", { input: patch }, declined.ctx);
    assert.equal(result.isError, true);
    assert.match(result.content, /^The user declined: Delete old\.txt\. Nothing was changed\./);
    assert.equal(declined.read("src/app.py")?.includes("go(1)"), true, "the file allowed before it is unchanged too");
    assert.equal(declined.read("src/new.py"), null);
  });

  it("says what's wrong with a file it can't add, delete, update or reach", async () => {
    const { ctx } = setUp("refusals");
    const one = async (body: string): Promise<string> => (await call("apply_patch", { input: `*** Begin Patch\n${body}\n*** End Patch` }, ctx)).content;
    assert.match(await one("*** Add File: keep.txt\n+x"), /keep\.txt already exists: change it with "\*\*\* Update File: keep\.txt"\. Nothing was changed\./);
    assert.match(await one("*** Delete File: nope.txt"), /No such file or folder: nope\.txt\.[\s\S]*It can't be deleted\. Nothing was changed\./);
    assert.match(await one("*** Update File: nope.py\n@@\n-a\n+b"), /To make it, use "\*\*\* Add File: nope\.py"\./);
    assert.match(await one("*** Update File: keep.txt\n*** Move to: old.txt\n@@\n-x\n+y"), /old\.txt already exists: the patch would move keep\.txt over it\./);
    assert.match(await one("*** Update File: ../outside.txt\n@@\n-a\n+b"), /outside/i);
  });

  it("takes a unified diff, and the names and argument names other agents use", async () => {
    const { ctx, read } = setUp("aliases");
    const diff = "--- a/keep.txt\n+++ b/keep.txt\n@@ -1 +1 @@\n-x\n+z\n";
    const result = await call("applyPatch", { patch: diff }, ctx);
    assert.equal(result.isError, false, result.content);
    assert.equal(read("keep.txt"), "z\n");
  });

  it("is applied when a model types it into bash, asking about each file as an edit, not running a command", async () => {
    const { root, asked, ctx, read } = setUp("in-bash");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "a.txt"), "one\n");
    const typed = "cd sub && apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+two\n*** End Patch\nEOF";
    // The shell is where the working directory is: a cd in the command is taken from there.
    await shell.run(`cd ${JSON.stringify(root)}`, { timeoutMs: 5000, signal: new AbortController().signal });
    const result = await call("bash", { command: typed }, ctx);
    assert.equal(result.isError, false, result.content);
    assert.equal(read("sub/a.txt"), "two\n");
    assert.deepEqual(asked, ["edit: Update sub/a.txt"]);
    assert.equal(ctx.state.lastRunSeq, 0, "it ran nothing, so it checked nothing");
  });
});
