/**
 * Project instruction files (AGENTS.md, CLAUDE.md): which are read, in what order, within what budget.
 */
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { findInstructions } from "../src/agent/instructions.ts";
import { tempDir } from "./helpers/run.ts";

/** Writes files under `root` from a map of relative path to content. */
function tree(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const shown = (cwd: string) => findInstructions(cwd).files.map((f) => [f.path, f.scope, f.text.trim()]);

describe("project instructions", () => {
  it("come from the repository's root down to the working directory, then from the folders below, AGENTS.md before CLAUDE.md", () => {
    const dir = tempDir();
    try {
      tree(dir.path, {
        ".git/HEAD": "ref: refs/heads/main\n",
        "AGENTS.md": "root rules",
        "CLAUDE.md": "never read: the folder has an AGENTS.md",
        "app/CLAUDE.md": "app rules (CLAUDE.md, for want of an AGENTS.md)",
        "app/web/AGENTS.md": "web rules",
        "app/web/api/AGENTS.md": "api rules",
        "app/lib/CLAUDE.md": "lib rules",
        "app/node_modules/dep/AGENTS.md": "a dependency's: never read",
        "app/.cache/AGENTS.md": "in a dot-folder: never read",
      });
      assert.deepEqual(shown(join(dir.path, "app")), [
        ["../AGENTS.md", null, "root rules"],
        ["CLAUDE.md", null, "app rules (CLAUDE.md, for want of an AGENTS.md)"],
        ["lib/CLAUDE.md", "lib", "lib rules"],
        ["web/AGENTS.md", "web", "web rules"],
        ["web/api/AGENTS.md", "web/api", "api rules"],
      ]);
      // Outside a repository, only the working directory and what is below it: not the folders above.
      const outside = tempDir();
      try {
        tree(outside.path, { "AGENTS.md": "above: never read", "work/AGENTS.md": "work rules" });
        assert.deepEqual(shown(join(outside.path, "work")), [["AGENTS.md", null, "work rules"]]);
      } finally {
        outside.cleanup();
      }
    } finally {
      dir.cleanup();
    }
  });

  it("read a file once however it is linked, skip empty ones, and find none where there are none", () => {
    const dir = tempDir();
    try {
      tree(dir.path, { ".git/HEAD": "x", "CLAUDE.md": "shared rules", "docs/AGENTS.md": "  \n", "src/main.ts": "" });
      symlinkSync("CLAUDE.md", join(dir.path, "AGENTS.md"));
      assert.deepEqual(shown(dir.path), [["AGENTS.md", null, "shared rules"]]);
      const empty = tempDir();
      try {
        tree(empty.path, { ".git/HEAD": "x", "src/main.ts": "" });
        assert.deepEqual(findInstructions(empty.path), { files: [], unread: [] });
      } finally {
        empty.cleanup();
      }
    } finally {
      dir.cleanup();
    }
  });

  it("stay within the budget: the file that doesn't fit is cut at a line's end, and those after it are named, not read", () => {
    const dir = tempDir();
    try {
      const line = "- a rule worth keeping, written out at some length to fill the budget\n";
      tree(dir.path, {
        ".git/HEAD": "x",
        "AGENTS.md": line.repeat(10),
        "a/AGENTS.md": line.repeat(40),
        "b/AGENTS.md": "b rules",
        "c/CLAUDE.md": "c rules",
      });
      const found = findInstructions(dir.path, 2048);
      assert.deepEqual(
        found.files.map((f) => [f.path, f.truncated]),
        [
          ["AGENTS.md", false],
          ["a/AGENTS.md", true],
        ],
      );
      const cut = found.files[1]!.text;
      assert.ok(Buffer.byteLength(cut) <= 2048 - Buffer.byteLength(line.repeat(10)), "within what was left");
      assert.ok(cut.endsWith("length to fill the budget"), "at a line's end");
      assert.deepEqual(found.unread, ["b/AGENTS.md", "c/CLAUDE.md"]);
    } finally {
      dir.cleanup();
    }
  });
});
