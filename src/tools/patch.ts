/**
 * apply_patch: several files, and several places in each, changed in one call, in the format models trained on
 * Codex-style edits write (or as a unified diff). All of it is made, or none: every file is read, changed and allowed
 * before any is written.
 */
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { writesMaskedSecret } from "../util/secrets.ts";
import { plural } from "../util/text.ts";
import { snippetAround } from "./edit-apply.ts";
import { noteEdit, readExisting } from "./files.ts";
import { applyHunks, parsePatch, PatchError, patchFiles } from "./patch-apply.ts";
import { checkAccess, isDirectory, notFound, resolvePath, type ResolvedPath } from "./paths.ts";
import { forgetSyntax, syntaxAfterEdit } from "./syntax.ts";
import { fail, ok, type Tool, type ToolContext, type ToolResult } from "./types.ts";

interface Planned {
  verb: "Update" | "Add" | "Delete" | "Move";
  path: ResolvedPath;
  to: ResolvedPath | null;
  before: string | null;
  /** Null for a file deleted. */
  after: string | null;
  /** Where each change starts in the new text. */
  lines: number[];
  how: string[];
}

const where = (lines: readonly number[]): string =>
  lines.length
    ? ` (${plural(lines.length, "change")}, at line${lines.length === 1 ? "" : "s"} ${lines.slice(0, 8).join(", ")}${lines.length > 8 ? ", …" : ""})`
    : "";

function described(p: Planned): string {
  if (p.verb === "Add") return `added ${p.path.display} (${plural(p.after!.split("\n").length - (p.after!.endsWith("\n") ? 1 : 0), "line")})`;
  if (p.verb === "Delete") return `deleted ${p.path.display}`;
  if (p.verb === "Move") return `moved ${p.path.display} to ${p.to!.display}${where(p.lines)}`;
  return `updated ${p.path.display}${where(p.lines)}`;
}

/** Applies a patch, its paths relative to `base` (the working directory, or the folder a command cd'd to). */
export async function applyPatch(text: string, ctx: ToolContext, base = ctx.root): Promise<ToolResult> {
  const masked = writesMaskedSecret(text);
  if (masked) return fail(masked, { errorKind: "masked_secret" });
  let parsed;
  try {
    parsed = parsePatch(text);
  } catch (error) {
    if (error instanceof PatchError) return fail(error.message, { errorKind: "patch_format" });
    throw error;
  }
  const unchanged = " Nothing was changed.";
  // Found from where the patch was applied; shown, as every tool shows paths, from the working directory.
  const at = (raw: string): ResolvedPath => resolvePath(ctx.root, resolve(base, raw));
  const planned: Planned[] = [];
  const named = new Set<string>();
  for (const op of parsed.ops) {
    const path = at(op.path);
    const denied = await checkAccess(ctx, path, true);
    if (denied) return fail(`${denied}${unchanged}`, { errorKind: "path_denied" });
    if (named.has(path.abs))
      return fail(`${path.display} is named twice in the patch: give all its changes under one "*** Update File:".${unchanged}`, { errorKind: "patch_format" });
    named.add(path.abs);
    if (isDirectory(path.abs)) return fail(`${path.display} is a folder, not a file.${unchanged}`, { errorKind: "is_folder" });
    const before = await readExisting(ctx, path);
    if (op.type === "add") {
      if (before !== null) return fail(`${path.display} already exists: change it with "*** Update File: ${op.path}".${unchanged}`, { errorKind: "exists" });
      planned.push({ verb: "Add", path, to: null, before: null, after: op.lines.length ? `${op.lines.join("\n")}\n` : "", lines: [1], how: [] });
      continue;
    }
    if (before === null) {
      const how = op.type === "delete" ? "It can't be deleted." : `To make it, use "*** Add File: ${op.path}".`;
      return fail(`${notFound(ctx, op.path, path)} ${how}${unchanged}`, { errorKind: "not_found" });
    }
    if (op.type === "delete") {
      planned.push({ verb: "Delete", path, to: null, before, after: null, lines: [], how: [] });
      continue;
    }
    const applied = applyHunks(before, op.hunks, path.display);
    if (!applied.ok) return fail(applied.error, { errorKind: "no_match" });
    let to: ResolvedPath | null = null;
    if (op.moveTo) {
      to = at(op.moveTo);
      const deniedTo = await checkAccess(ctx, to, true);
      if (deniedTo) return fail(`${deniedTo}${unchanged}`, { errorKind: "path_denied" });
      if (to.abs === path.abs) to = null;
      else if (named.has(to.abs) || (await readExisting(ctx, to)) !== null)
        return fail(`${to.display} already exists: the patch would move ${path.display} over it.${unchanged}`, { errorKind: "exists" });
      else named.add(to.abs);
    }
    planned.push({ verb: to ? "Move" : "Update", path, to, before, after: applied.text, lines: applied.lines, how: applied.how });
  }

  // Allowed, file by file, before anything is written.
  const diffs = planned.map((p) => ({ path: (p.to ?? p.path).abs, oldText: p.before, newText: p.after ?? "" }));
  for (const [i, p] of planned.entries()) {
    const title = p.verb === "Move" ? `Move ${p.path.display} to ${p.to!.display}` : `${p.verb} ${p.path.display}`;
    if (!(await ctx.permissions.ask("edit", { toolCallId: ctx.callId, title, toolKind: "edit", rawInput: { path: diffs[i]!.path }, diff: diffs[i]! }))) {
      return fail(`The user declined: ${title}.${unchanged} Don't make it again; choose another approach or explain what you need.`, { errorKind: "declined" });
    }
  }

  const done: string[] = [];
  for (const p of planned) {
    try {
      if (p.after !== null) await ctx.files.writeText((p.to ?? p.path).abs, p.after);
      if (p.verb === "Delete" || p.verb === "Move") unlinkSync(p.path.abs);
    } catch (error) {
      return fail(`${p.path.display} could not be written: ${(error as Error).message}.${done.length ? ` Already done: ${done.join("; ")}.` : unchanged}`, {
        errorKind: "write_failed",
      });
    }
    noteEdit(ctx, (p.to ?? p.path).display);
    if (p.to) noteEdit(ctx, p.path.display);
    done.push(described(p));
  }

  // Each file left behind, parsed; one moved keeps what was said of it.
  const checks: string[] = [];
  let broken = 0;
  for (const p of planned) {
    const said = p.verb === "Delete" || p.verb === "Move" ? forgetSyntax(ctx, p.path.display) : false;
    if (p.after === null) continue;
    if (said) ctx.state.syntaxBroken.add(p.to!.display);
    const syntax = await syntaxAfterEdit(ctx, (p.to ?? p.path).display, p.before, p.after);
    if (!syntax) continue;
    checks.push(syntax.note);
    if (syntax.broken) broken++;
  }

  const notes = planned.filter((p) => p.how.length).map((p) => `${(p.to ?? p.path).display}: ${p.how.join("; ")}`);
  const one = planned.length === 1 ? planned[0]! : null;
  const snippet = one && one.after !== null && one.lines.length && one.verb !== "Add" ? `\n${snippetAround(one.after, one.lines[0]!, 3)}` : "";
  const content = `Patched: ${done.join("; ")}.${notes.length ? ` (Found not exactly: ${notes.join("; ")}.)` : ""}${snippet}${checks.length ? `\n${checks.join("\n")}` : ""}`;
  return ok(content, {
    ...(one ? { diff: diffs[0]! } : { diffs }),
    locations: planned.map((p) => ({ path: (p.to ?? p.path).abs, ...(p.lines.length ? { line: p.lines[0]! } : {}) })),
    ...(broken ? { syntaxErrors: broken } : {}),
  });
}

export const applyPatchTool: Tool = {
  name: "apply_patch",
  description: [
    "Change files with a patch: several files, and several places in each, in one call. All of it is made, or none.",
    "The patch: *** Begin Patch, then for each file *** Update File: path (with *** Move to: new/path after it to",
    "rename it), *** Add File: path (each line after a +) or *** Delete File: path, then *** End Patch. In an update,",
    "each change starts with @@ (optionally followed by a line to find first, like def a_function():), then its",
    "lines: kept after a space, taken out after -, put in after +. Give about three lines kept before and after a",
    "change, so it is found once. A unified diff (--- a/x, +++ b/x, @@ … @@) works too.",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      input: { type: "string", description: "The patch, from *** Begin Patch to *** End Patch (or a unified diff)." },
    },
    required: ["input"],
    additionalProperties: false,
  },
  readOnly: false,
  kind: "edit",
  aliases: ["applypatch", "patch", "applydiff", "patchfile", "patchfiles"],
  argAliases: { patch: "input", diff: "input", patchtext: "input", text: "input", content: "input", changes: "input", unifieddiff: "input" },
  title: (args) => {
    const files = patchFiles(String(args.input ?? ""));
    return files.length ? `Patch ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}` : "Apply a patch";
  },
  run: (args, ctx) => applyPatch(String(args.input), ctx),
};
