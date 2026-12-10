/**
 * The file and search tools against a real folder, through the registry as the loop calls them.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type PermissionGate, type ToolContext, type ToolResult } from "../src/tools/types.ts";
import { IMAGE_FIXTURES, png, pngHeader } from "./helpers/images.ts";
import { tempDir } from "./helpers/run.ts";

const registry = defaultTools();
let dir: ReturnType<typeof tempDir>;
let shell: ShellSession;

function context(overrides: Partial<ToolContext> = {}): ToolContext {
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
    ...overrides,
  };
}

async function call(name: string, args: Record<string, unknown>, ctx = context()): Promise<ToolResult> {
  const p = registry.prepare({ id: "t1", name, arguments: JSON.stringify(args) });
  if (!p.ok) return { content: p.error, isError: true };
  return p.tool.run(p.args, ctx);
}

before(() => {
  dir = tempDir();
  shell = new ShellSession({ cwd: dir.path });
  mkdirSync(join(dir.path, "src", "lib"), { recursive: true });
  mkdirSync(join(dir.path, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir.path, "src", "main.ts"), 'import { f } from "./lib/f";\nconsole.log(f());\n// TODO: tidy\n');
  writeFileSync(join(dir.path, "src", "lib", "f.ts"), "export function f() {\n  return 42;\n}\n");
  writeFileSync(join(dir.path, "node_modules", "dep", "index.ts"), "// TODO in a dependency\n");
  writeFileSync(join(dir.path, "big.txt"), Array.from({ length: 3000 }, (_, i) => `row ${i + 1}`).join("\n") + "\n");
  writeFileSync(join(dir.path, "blob.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
});
after(async () => {
  await shell.dispose();
  dir.cleanup();
});

describe("read", () => {
  it("numbers lines and says what is left", async () => {
    const r = await call("read", { path: "big.txt", offset: 2999 });
    assert.equal(r.isError, false);
    assert.equal(r.content, "big.txt: lines 2999-3000 of 3000\n  2999\trow 2999\n  3000\trow 3000");
    const head = await call("read", { path: "big.txt" });
    assert.match(head.content, /^big\.txt: lines 1-2000 of 3000\n {5}1\trow 1\n/);
    assert.match(head.content, /\(1,000 more lines: read on with offset 2001\.\)$/);
  });

  it("lists a folder, refuses a binary file, and helps with a wrong path", async () => {
    assert.match((await call("read", { path: "src" })).content, /src is a folder with 2 entries:\nlib\/\nmain\.ts/);
    const bin = await call("read", { path: "blob.bin" });
    assert.ok(bin.isError);
    assert.match(bin.content, /binary file \(8 bytes\)/);
    const missing = await call("read", { path: "src/mian.ts" });
    assert.ok(missing.isError);
    assert.match(missing.content, /No such file or folder: src\/mian\.ts\. src has: lib, main\.ts\./);
  });

  it("shows an image to a model that takes images, says what it is to one that doesn't, and asks for a smaller copy of a huge one", async () => {
    const file = png(32, 16);
    writeFileSync(join(dir.path, "shot.png"), file);
    const shown = await call("read", { path: "shot.png" }, context({ images: true }));
    assert.equal(shown.isError, false);
    assert.equal(shown.content, `shot.png: a 32×16 PNG image (${file.length} bytes), shown below.`);
    assert.equal(shown.images?.length, 1);
    const [image] = shown.images!;
    assert.deepEqual([image!.mediaType, image!.width, image!.height], ["image/png", 32, 16]);
    assert.deepEqual(Buffer.from(image!.data, "base64"), file);
    const blind = await call("read", { path: "shot.png" });
    assert.ok(blind.isError);
    assert.equal(blind.images, undefined);
    assert.match(blind.content, /^shot\.png is a 32×16 PNG image \(\d+ bytes\), and this model isn't shown images: look at it with a command/);
    writeFileSync(join(dir.path, "huge.png"), Buffer.concat([pngHeader(4000, 3000), Buffer.alloc(4_000_000)]));
    const huge = await call("read", { path: "huge.png" }, context({ images: true }));
    assert.ok(huge.isError);
    assert.match(huge.content, /^huge\.png is a 4000×3000 PNG image of 4,000,033 bytes, too large to show: make a smaller copy/);
    writeFileSync(join(dir.path, "wide.png"), Buffer.concat([pngHeader(9000, 20), Buffer.alloc(100)]));
    assert.match((await call("read", { path: "wide.png" }, context({ images: true }))).content, /9000×20 PNG image .*too large to show/);
  });

  it("asks for a smaller copy of an image over 2576 pixels a side, the most a current model is shown", async () => {
    writeFileSync(join(dir.path, "tall.png"), Buffer.concat([pngHeader(20, 3000), Buffer.alloc(100)]));
    const tall = await call("read", { path: "tall.png" }, context({ images: true }));
    assert.ok(tall.isError);
    assert.equal(
      tall.content,
      "tall.png is a 20×3000 PNG image too large to show (more than 2576 pixels a side): make a smaller copy, at most 2576 pixels a side (python3 with PIL: Image.thumbnail((2576, 2576)); ffmpeg -i in -vf scale=2576:2576:force_original_aspect_ratio=decrease out.png; convert in -resize 2576x2576 out.png), and read that.",
    );
    writeFileSync(join(dir.path, "edge.png"), Buffer.concat([pngHeader(2576, 10), Buffer.alloc(100)]));
    assert.equal((await call("read", { path: "edge.png" }, context({ images: true }))).isError, false, "2576 itself is shown");
  });

  it("shows a real JPEG, progressive, as an image of its kind and size, byte for byte", async () => {
    const file = readFileSync(join(IMAGE_FIXTURES, "progressive.jpg"));
    writeFileSync(join(dir.path, "photo.jpg"), file);
    const shown = await call("read", { path: "photo.jpg" }, context({ images: true }));
    assert.equal(shown.content, `photo.jpg: a 20×10 JPEG image (${file.length} bytes), shown below.`);
    const [image] = shown.images!;
    assert.deepEqual([image!.mediaType, image!.width, image!.height], ["image/jpeg", 20, 10]);
    assert.deepEqual(Buffer.from(image!.data, "base64"), file);
  });

  it("stays inside the working directory, symlinks included", async () => {
    const outside = tempDir("ia-outside-");
    try {
      writeFileSync(join(outside.path, "secret.txt"), "secret\n");
      symlinkSync(outside.path, join(dir.path, "link"));
      for (const path of [join(outside.path, "secret.txt"), "../" + outside.path.split("/").pop() + "/secret.txt", "link/secret.txt"]) {
        const r = await call("read", { path });
        assert.ok(r.isError, path);
        assert.match(r.content, /outside the working directory/);
      }
      const allowed = await call("read", { path: "link/secret.txt" }, context({ allowOutside: true }));
      assert.match(allowed.content, /1\tsecret/);
    } finally {
      outside.cleanup();
    }
  });
});

describe("write and edit", () => {
  it("writes a new file with its folders and tracks the change", async () => {
    const ctx = context();
    const r = await call("write", { path: "out/deep/new.txt", content: "one\ntwo\n" }, ctx);
    assert.equal(r.content, "Created out/deep/new.txt (2 lines, 8 bytes).");
    assert.equal(readFileSync(join(dir.path, "out/deep/new.txt"), "utf8"), "one\ntwo\n");
    assert.deepEqual([...ctx.state.editedSinceRun], ["out/deep/new.txt"]);
    assert.equal(r.diff?.oldText, null);
  });

  it("edits a file and shows the lines around the change", async () => {
    writeFileSync(join(dir.path, "e.py"), "x = 1\ny = 2\nz = 3\n");
    const r = await call("edit", { path: "e.py", old_string: "y = 2", new_string: "y = 20" });
    assert.equal(r.isError, false, r.content);
    assert.match(r.content, /^Edited e\.py: 1 replacement at line 2\.\n {5}1\tx = 1\n {5}2\ty = 20\n {5}3\tz = 3$/);
    assert.equal(readFileSync(join(dir.path, "e.py"), "utf8"), "x = 1\ny = 20\nz = 3\n");
  });

  it("creates a file from an edit with an empty old_string, and refuses edits to missing files otherwise", async () => {
    assert.match((await call("edit", { path: "fresh.txt", old_string: "", new_string: "hi\n" })).content, /Created fresh\.txt/);
    const r = await call("edit", { path: "nothere.txt", old_string: "a", new_string: "b" });
    assert.ok(r.isError);
    assert.match(r.content, /To create a file, use write/);
  });

  it("takes read's line numbers out of written content", async () => {
    const r = await call("write", { path: "numbered.txt", content: "     1\talpha\n     2\tbeta\n" });
    assert.match(r.content, /line numbers, copied into the content, were taken out/);
    assert.equal(readFileSync(join(dir.path, "numbered.txt"), "utf8"), "alpha\nbeta\n");
  });

  it("keeps a TSV's first column: only read's own numbering is taken out", async () => {
    const r = await call("write", { path: "data.tsv", content: "1\tAlice\n2\tBob\n3\tCarol\n" });
    assert.equal(r.content, "Created data.tsv (3 lines, 22 bytes).");
    assert.equal(readFileSync(join(dir.path, "data.tsv"), "utf8"), "1\tAlice\n2\tBob\n3\tCarol\n");
  });

  it("doesn't write through a dangling symlink to outside the working directory", async () => {
    const outside = tempDir("ia-outside-");
    try {
      symlinkSync(join(outside.path, "not-yet.txt"), join(dir.path, "dangling"));
      const r = await call("write", { path: "dangling", content: "x" });
      assert.ok(r.isError);
      assert.match(r.content, /outside the working directory/);
      assert.equal(existsSync(join(outside.path, "not-yet.txt")), false);
    } finally {
      outside.cleanup();
    }
  });

  it("asks permission and respects a refusal", async () => {
    const asked: string[] = [];
    const deny: PermissionGate = {
      ask: async (kind, request) => {
        asked.push(`${kind}: ${request.title}`);
        return false;
      },
    };
    const r = await call("write", { path: "denied.txt", content: "x" }, context({ permissions: deny }));
    assert.ok(r.isError);
    assert.match(r.content, /declined/);
    assert.deepEqual(asked, ["edit: Write denied.txt"]);
  });
});

for (const mode of ["ripgrep", "fallback"] as const) {
  describe(`glob and grep (${mode})`, () => {
    before(() => {
      if (mode === "fallback") process.env.INVINCIBLE_AGENT_NO_RG = "1";
      else delete process.env.INVINCIBLE_AGENT_NO_RG;
    });
    after(() => {
      delete process.env.INVINCIBLE_AGENT_NO_RG;
    });

    it("finds files by pattern, skipping node_modules", async () => {
      const r = await call("glob", { pattern: "**/*.ts" });
      assert.equal(r.content, "2 files:\nsrc/lib/f.ts\nsrc/main.ts");
      assert.equal((await call("glob", { pattern: "*.ts", path: "src/lib" })).content, "1 file:\nsrc/lib/f.ts");
      assert.match((await call("glob", { pattern: "node_modules/**/*.ts" })).content, /node_modules\/dep\/index\.ts/);
      assert.match((await call("glob", { pattern: "*.nope" })).content, /No files match/);
    });

    it("searches contents with line numbers", async () => {
      assert.equal((await call("grep", { pattern: "TODO" })).content, "src/main.ts:3:// TODO: tidy");
      assert.equal((await call("grep", { pattern: "return \\d+", glob: "*.ts" })).content, "src/lib/f.ts:2:  return 42;");
      assert.equal((await call("grep", { pattern: "todo", ignore_case: true, files_only: true })).content, "src/main.ts");
      assert.equal((await call("grep", { pattern: "42", path: "src/lib/f.ts" })).content, "src/lib/f.ts:2:  return 42;");
      assert.match((await call("grep", { pattern: "nothing-matches-this" })).content, /No matches/);
      const context1 = await call("grep", { pattern: "return", context: 1, path: "src" });
      assert.match(context1.content, /src\/lib\/f\.ts-1-export function f\(\) \{\nsrc\/lib\/f\.ts:2:  return 42;\nsrc\/lib\/f\.ts-3-\}/);
    });

    it("reports a bad regular expression", async () => {
      const r = await call("grep", { pattern: "(" });
      assert.ok(r.isError);
    });
  });
}

describe("plan", () => {
  it("keeps the checklist and reports it", async () => {
    const plans: unknown[] = [];
    const ctx = context({ onPlan: (items) => plans.push(items) });
    const r = await call(
      "plan",
      {
        items: [
          { text: "explore", status: "completed" },
          { text: "fix", status: "in_progress" },
          { text: "test", status: "pending" },
        ],
      },
      ctx,
    );
    assert.equal(r.content, "Plan (1 of 3 done):\n[x] explore\n[>] fix\n[ ] test");
    assert.equal(ctx.state.plan.length, 3);
    assert.equal(plans.length, 1);
  });
});

describe("verify", () => {
  it("runs each check and reports it passed or failed by its exit code, with a failure's output", async () => {
    const ctx = context();
    writeFileSync(join(dir.path, "v.txt"), "hello\n");
    const r = await call(
      "verify",
      {
        checks: [
          { requirement: "v.txt holds hello", command: "grep -qx hello v.txt" },
          { requirement: "v.txt holds bye", command: "grep -qx bye v.txt || { echo 'no bye in v.txt'; exit 3; }" },
        ],
      },
      ctx,
    );
    assert.equal(r.isError, false, "the tool worked; the checks are its answer");
    assert.match(r.content, /^2 checks: 1 passed, 1 failed\./);
    assert.match(r.content, /^1\. PASS: v\.txt holds hello$/m);
    assert.match(r.content, /^2\. FAIL \(exit 3\): v\.txt holds bye$/m);
    assert.match(r.content, /no bye in v\.txt/);
    assert.deepEqual(ctx.state.lastVerify, { seq: ctx.state.seq, passed: 1, failed: ["v.txt holds bye"], unchecked: [] });
  });

  it("counts a check that can't fail as unchecked: true, exit 0, or an echo alone", async () => {
    const ctx = context();
    const r = await call(
      "verify",
      {
        checks: [
          { requirement: "a", command: "true" },
          { requirement: "b", command: " exit 0 ;" },
          { requirement: "c", command: "echo it works" },
          { requirement: "d", command: "echo ok && test -d ." },
        ],
      },
      ctx,
    );
    assert.match(r.content, /^4 checks: 1 passed, 0 failed, 3 unchecked\./);
    for (const [n, req] of [
      [1, "a"],
      [2, "b"],
      [3, "c"],
    ])
      assert.match(r.content, new RegExp(`^${n}\\. UNCHECKED: ${req} \\(it can't fail`, "m"));
    assert.match(r.content, /^4\. PASS: d$/m);
    assert.deepEqual(ctx.state.lastVerify?.unchecked, ["a", "b", "c"]);
  });

  it("refuses a blocked command as bash does, kills a check at its timeout, and takes no empty list", async () => {
    const blocked = await call("verify", { checks: [{ requirement: "x", command: "rm -f nothing" }] }, context({ blockRules: [["rm"]] }));
    assert.match(blocked.content, /^1\. UNCHECKED: x \(refused:/m);
    const slow = await call("verify", { checks: [{ requirement: "slow", command: "sleep 5", timeout: 1 }] }, context());
    assert.match(slow.content, /^1\. FAIL \(timed out after 1 s\): slow$/m);
    const none = await call("verify", { checks: [] }, context());
    assert.equal(none.isError, true);
    assert.equal(none.errorKind, "bad_args", "counted by kind, as every tool's failures are");
  });
});
