/**
 * Patches, kept pure for testing: the format models trained on Codex-style edits write, and unified diffs.
 *
 *   *** Begin Patch
 *   *** Add File: path          then the file's lines, each after a "+"
 *   *** Delete File: path
 *   *** Update File: path       then, optionally, *** Move to: new/path
 *   @@ an optional line to find first (a function's or a class's)
 *    a line kept (after a space)
 *   -a line taken out
 *   +a line put in
 *   *** End of File             (the change before it ends the file)
 *   *** End Patch
 *
 * A unified diff (--- a/x, +++ b/x, @@ -1,3 +1,4 @@) is read as the same changes; its line numbers aren't needed, the
 * lines are. A change is found by its lines (kept and taken out) after the one before it, exactly, then with trailing
 * whitespace, then all whitespace, then typographic quotes and dashes forgiven, as edit finds old_string.
 */
import { closestLines, plainLine } from "./edit-apply.ts";

export interface Hunk {
  /** The text after "@@": a line to find before the change, or null. */
  anchor: string | null;
  /** The lines kept and taken out, in order: what is found. */
  old: string[];
  /** The lines kept and put in, in order: what replaces it. */
  next: string[];
  /** The change ends the file (*** End of File). */
  atEnd: boolean;
}

export type PatchOp =
  | { type: "add"; path: string; lines: string[] }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; moveTo: string | null; hunks: Hunk[] };

export interface ParsedPatch {
  ops: PatchOp[];
  /** Which format the model wrote. */
  format: "patch" | "diff";
}

export class PatchError extends Error {}

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";

/** Whether the text is a unified diff rather than the *** Begin Patch format. */
export function isUnifiedDiff(text: string): boolean {
  if (text.includes(BEGIN) || /^\*\*\* (Add|Update|Delete) File:/m.test(text)) return false;
  return /^diff --git /m.test(text) || /^--- \S.*\n\+\+\+ \S/m.test(text);
}

/** The patch inside a model's text: without code fences around it. */
function unwrap(text: string): string {
  const fenced = /^\s*```[\w-]*\s*\n([\s\S]*?)\n\s*```\s*$/.exec(text);
  return (fenced ? fenced[1]! : text).replace(/\r\n/g, "\n");
}

const EXAMPLE = `${BEGIN}\n*** Update File: path/to/file\n@@ def a_function():\n a line kept\n-a line taken out\n+a line put in\n${END}`;

export function parsePatch(raw: string): ParsedPatch {
  const text = unwrap(raw);
  if (isUnifiedDiff(text)) return { ops: parseUnified(text), format: "diff" };
  if (!/^\*\*\* (Add|Update|Delete) File:/m.test(text)) {
    throw new PatchError(
      `No file named: a patch names each file it changes ("*** Update File: path", "*** Add File: path" or "*** Delete File: path"). A patch looks like:\n${EXAMPLE}`,
    );
  }
  const lines = text.split("\n");
  const begin = lines.findIndex((l) => l.trim() === BEGIN);
  const endAt = lines.findIndex((l, i) => i > begin && l.trim() === END);
  const body = lines.slice(begin + 1, endAt === -1 ? lines.length : endAt);
  const ops: PatchOp[] = [];
  let current: PatchOp | null = null;
  let hunk: Hunk | null = null;
  const header = (line: string, name: string): string | null => {
    const match = new RegExp(`^\\*\\*\\* ${name}:\\s*(.+?)\\s*$`).exec(line);
    return match ? match[1]! : null;
  };
  for (const line of body) {
    const add = header(line, "Add File");
    const del = header(line, "Delete File");
    const update = header(line, "Update File");
    if (add !== null || del !== null || update !== null) {
      current =
        add !== null
          ? { type: "add", path: add, lines: [] }
          : del !== null
            ? { type: "delete", path: del }
            : { type: "update", path: update!, moveTo: null, hunks: [] };
      ops.push(current);
      hunk = null;
      continue;
    }
    const moveTo = header(line, "Move to");
    if (moveTo !== null) {
      if (current?.type !== "update") throw new PatchError(`"*** Move to: ${moveTo}" belongs right after an "*** Update File:" line.`);
      current.moveTo = moveTo;
      continue;
    }
    if (current === null) {
      if (line.trim())
        throw new PatchError(
          `The patch must name a file first ("*** Update File: path", "*** Add File: path" or "*** Delete File: path"), not start with: ${line.slice(0, 80)}`,
        );
      continue;
    }
    if (current.type === "add") {
      // Each line after a "+"; a line without one (a blank line, say) is taken as it is.
      current.lines.push(line.startsWith("+") ? line.slice(1) : line);
      continue;
    }
    if (current.type === "delete") {
      if (line.trim()) throw new PatchError(`"*** Delete File: ${current.path}" takes no lines after it, but has: ${line.slice(0, 80)}`);
      continue;
    }
    if (line.startsWith("@@")) {
      const anchor = line
        .replace(/^@@+/, "")
        .replace(/@@+\s*$/, "")
        .trim();
      hunk = { anchor: anchor || null, old: [], next: [], atEnd: false };
      current.hunks.push(hunk);
      continue;
    }
    if (line.trim() === "*** End of File") {
      if (hunk) hunk.atEnd = true;
      continue;
    }
    if (!hunk) {
      hunk = { anchor: null, old: [], next: [], atEnd: false };
      current.hunks.push(hunk);
    }
    if (line.startsWith("-")) hunk.old.push(line.slice(1));
    else if (line.startsWith("+")) hunk.next.push(line.slice(1));
    else {
      // A line kept: after a space, or (as models often write them) a blank line or a line without its space.
      const kept = line.startsWith(" ") ? line.slice(1) : line;
      hunk.old.push(kept);
      hunk.next.push(kept);
    }
  }
  for (const op of ops) {
    if (op.type === "add" && op.lines.length && op.lines[op.lines.length - 1] === "") op.lines.pop();
    if (op.type === "update") {
      // Trailing blank lines kept are the patch's end, not lines of the file.
      for (const h of op.hunks) {
        while (h.old.length && h.next.length && h.old[h.old.length - 1] === "" && h.next[h.next.length - 1] === "") {
          h.old.pop();
          h.next.pop();
        }
      }
      op.hunks = op.hunks.filter((h) => h.old.length || h.next.length);
      if (!op.hunks.length && !op.moveTo)
        throw new PatchError(
          `"*** Update File: ${op.path}" has no changes: give each one after "@@", its lines kept after a space, taken out after "-", put in after "+".`,
        );
    }
  }
  return { ops, format: "patch" };
}

/** A unified diff, as the same changes: files by their ---/+++ lines, changes by their @@ lines. */
function parseUnified(text: string): PatchOp[] {
  const lines = text.split("\n");
  const ops: PatchOp[] = [];
  const path = (raw: string): string | null => {
    const name = raw.replace(/\t.*$/, "").trim();
    return name === "/dev/null" ? null : name.replace(/^[ab]\//, "");
  };
  let current: PatchOp | null = null;
  let hunk: Hunk | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const from = path(line.slice(4));
      const to = path(lines[i + 1]!.slice(4));
      i++;
      hunk = null;
      if (from === null && to === null) throw new PatchError("A file in the diff is /dev/null on both sides.");
      current =
        from === null
          ? { type: "add", path: to!, lines: [] }
          : to === null
            ? { type: "delete", path: from }
            : { type: "update", path: from, moveTo: to !== from ? to : null, hunks: [] };
      ops.push(current);
      continue;
    }
    if (!current || current.type === "delete") continue;
    if (line.startsWith("@@")) {
      if (current.type === "update") {
        hunk = { anchor: null, old: [], next: [], atEnd: false };
        current.hunks.push(hunk);
      }
      continue;
    }
    if (line.startsWith("\\")) continue;
    if (/^(diff --git|index |new file mode|deleted file mode|similarity index|rename (from|to) |old mode|new mode)/.test(line)) continue;
    if (current.type === "add") {
      if (line.startsWith("+")) current.lines.push(line.slice(1));
      continue;
    }
    if (!hunk) continue;
    if (line.startsWith("-")) hunk.old.push(line.slice(1));
    else if (line.startsWith("+")) hunk.next.push(line.slice(1));
    else if (line.startsWith(" ") || line === "") {
      hunk.old.push(line.slice(1));
      hunk.next.push(line.slice(1));
    }
  }
  for (const op of ops) {
    if (op.type === "update") {
      for (const h of op.hunks) {
        while (h.old.length && h.next.length && h.old[h.old.length - 1] === "" && h.next[h.next.length - 1] === "") {
          h.old.pop();
          h.next.pop();
        }
      }
      op.hunks = op.hunks.filter((h) => h.old.length || h.next.length);
    }
  }
  if (!ops.length) throw new PatchError("No files found in the diff: each needs its --- and +++ lines.");
  return ops;
}

/** The files a patch names (for a title), or none if it doesn't parse. */
export function patchFiles(text: string): string[] {
  try {
    return parsePatch(text).ops.map((op) => (op.type === "update" && op.moveTo ? `${op.path} → ${op.moveTo}` : op.path));
  } catch {
    return [];
  }
}

const COMPARE: { how: string | null; same: (a: string, b: string) => boolean }[] = [
  { how: null, same: (a, b) => a === b },
  { how: "trailing whitespace ignored", same: (a, b) => a.trimEnd() === b.trimEnd() },
  { how: "whitespace ignored", same: (a, b) => a.trim() === b.trim() },
  { how: "whitespace, quotes and dashes ignored", same: (a, b) => plainLine(a) === plainLine(b) },
];

const ordinal = (n: number): string => (n === 1 ? "first" : n === 2 ? "second" : n === 3 ? "third" : `${n}th`);

/** Where `want` is in `lines`, from `from` on (and then anywhere, if found only once there), or -1. */
function find(lines: readonly string[], want: readonly string[], from: number, atEnd: boolean): { at: number; how: string | null } | null {
  for (const { how, same } of COMPARE) {
    const fits = (at: number): boolean => want.every((w, k) => same(lines[at + k]!, w));
    if (atEnd) {
      const at = lines.length - want.length;
      if (at >= 0 && fits(at)) return { at, how };
      continue;
    }
    for (let at = from; at + want.length <= lines.length; at++) if (fits(at)) return { at, how };
    // Before the change it should follow: only when it is there once, as patches written out of order are.
    const earlier: number[] = [];
    for (let at = 0; at < Math.min(from, lines.length - want.length + 1); at++) if (fits(at)) earlier.push(at);
    if (earlier.length === 1) return { at: earlier[0]!, how: how ? `${how}, before the change it should follow` : "before the change it should follow" };
  }
  return null;
}

export interface HunksApplied {
  ok: true;
  text: string;
  /** Where each change starts in the new text (1-based lines). */
  lines: number[];
  /** How the changes not found exactly were found, in words. */
  how: string[];
}

/** The file's text with the changes made, in order; or which change didn't fit, and the lines most like it. */
export function applyHunks(content: string, hunks: readonly Hunk[], display: string): HunksApplied | { ok: false; error: string } {
  const crlf = content.includes("\r\n");
  const lines = content.split(/\r?\n/);
  const endsWithNewline = lines.length > 1 && lines[lines.length - 1] === "";
  if (endsWithNewline || content === "") lines.pop();
  const starts: number[] = [];
  const how: string[] = [];
  let cursor = 0;
  for (let n = 0; n < hunks.length; n++) {
    const hunk = hunks[n]!;
    let from = cursor;
    let anchorAt = -1;
    if (hunk.anchor) {
      const anchor = hunk.anchor.trim();
      anchorAt = lines.findIndex((l, i) => i >= cursor && (l.trim() === anchor || (anchor.length > 3 && l.includes(anchor))));
      if (anchorAt !== -1) from = anchorAt;
    }
    if (!hunk.old.length) {
      // Only lines put in: after the anchor's line, or at the end.
      const at = anchorAt !== -1 && !hunk.atEnd ? anchorAt + 1 : lines.length;
      lines.splice(at, 0, ...hunk.next);
      starts.push(at + 1);
      cursor = at + hunk.next.length;
      continue;
    }
    const found = find(lines, hunk.old, from, hunk.atEnd);
    if (!found) {
      const shown = hunk.old
        .slice(0, 12)
        .map((l) => `  ${l}`)
        .join("\n");
      const near = closestLines(lines.join("\n"), hunk.old.join("\n"));
      return {
        ok: false,
        error:
          `${display}: the ${ordinal(n + 1)} change didn't fit: these lines (kept and taken out) weren't found${hunk.anchor ? ` after "${hunk.anchor}"` : ""}${hunk.atEnd ? " at the end of the file" : ""}:\n${shown}${hunk.old.length > 12 ? "\n  …" : ""}\n` +
          (near ? `The lines most like them:\n${near}\n` : "") +
          "Nothing was changed. Read the file again and write the lines kept and taken out exactly as they are.",
      };
    }
    if (found.how) how.push(`the ${ordinal(n + 1)} change: ${found.how}`);
    lines.splice(found.at, hunk.old.length, ...hunk.next);
    // Where it changes: past the lines it keeps first.
    let kept = 0;
    while (kept < hunk.old.length && kept < hunk.next.length && hunk.old[kept] === hunk.next[kept]) kept++;
    starts.push(found.at + Math.min(kept, Math.max(hunk.next.length - 1, 0)) + 1);
    cursor = found.at + hunk.next.length;
  }
  const eol = crlf ? "\r\n" : "\n";
  const text = lines.join(eol) + (endsWithNewline || (content === "" && lines.length) ? eol : "");
  return { ok: true, text, lines: starts, how };
}

/**
 * apply_patch typed as a command ("apply_patch <<'EOF' … EOF", "cd sub && apply_patch '…'"), as models trained on
 * Codex-style edits run it: the patch, and the folder it was run in. Null for any other command.
 */
export function patchInCommand(command: string): { text: string; cd: string | null } | null {
  const cdThen = String.raw`^\s*(?:cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*)?`;
  const heredoc = new RegExp(`${cdThen}apply_patch\\s*<<-?\\s*(['"]?)([A-Za-z_][\\w-]*)\\2[^\\n]*\\n([\\s\\S]*?)\\n[ \\t]*\\3[ \\t]*$`).exec(command.trimEnd());
  const quoted = heredoc ? null : new RegExp(`${cdThen}apply_patch\\s+(['"])([\\s\\S]*)\\2\\s*$`).exec(command.trimEnd());
  const match = heredoc ?? quoted;
  if (!match) return null;
  const text = heredoc ? heredoc[4]! : quoted![3]!;
  if (!text.includes(BEGIN) && !isUnifiedDiff(text)) return null;
  const cd = match[1] ? match[1].replace(/^(['"])(.*)\1$/, "$2") : null;
  return { text, cd };
}
