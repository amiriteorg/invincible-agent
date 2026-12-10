/**
 * The edit tool's matching, kept pure for testing. `old_string` is found exactly; failing that, with the line numbers
 * a model copied from `read` taken out; failing that, as whole lines compared loosely (indentation, inner spacing,
 * trailing whitespace and typographic quotes forgiven), and only if that finds one place (or replace_all). When it
 * still isn't found, the error shows the lines most like it, with their numbers.
 */
import { numberLines } from "../util/text.ts";

export interface EditApplied {
  ok: true;
  text: string;
  count: number;
  /** Where each replacement starts in the new text (1-based lines). */
  lines: number[];
  /** How it was found when not exactly, in words. */
  how: string | null;
  /** Lines the replacement spans. */
  size: number;
}

export interface EditRefused {
  ok: false;
  error: string;
  /** no_match: old_string isn't in the file; ambiguous: it is there more than once; bad_args: nothing to do. */
  kind: "no_match" | "ambiguous" | "bad_args";
}

const refuse = (error: string, kind: EditRefused["kind"]): EditRefused => ({ ok: false, error, kind });

/** A line as compared when nothing matches exactly. */
export function plainLine(line: string): string {
  return line
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐-―−]/g, "-")
    .replace(/[\s  -​  　﻿]+/g, " ")
    .trim();
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset; i = text.indexOf("\n", i + 1)) line++;
  return line;
}

const countLines = (s: string): number => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));

function exactSpans(text: string, old: string): [number, number][] {
  const spans: [number, number][] = [];
  for (let at = text.indexOf(old); at !== -1; at = text.indexOf(old, at + old.length)) spans.push([at, at + old.length]);
  return spans;
}

function replaceSpans(text: string, spans: readonly [number, number][], next: string): { text: string; lines: number[] } {
  let out = "";
  let at = 0;
  const lines: number[] = [];
  for (const [start, end] of spans) {
    out += text.slice(at, start);
    lines.push(lineAt(out, out.length));
    out += next;
    at = end;
  }
  return { text: out + text.slice(at), lines };
}

function manyPlaces(text: string, starts: number[], loosely: boolean): EditRefused {
  const where = starts.slice(0, 10).map((s) => lineAt(text, s));
  return refuse(
    `old_string ${loosely ? "(compared ignoring whitespace) " : ""}is in the file ${starts.length} times, at lines ${where.join(", ")}${starts.length > 10 ? ", …" : ""}. Include more of the surrounding lines so it is found once, or set replace_all to change every one.`,
    "ambiguous",
  );
}

/** A line number as read writes it: right-aligned in six columns, then a tab. */
const READ_NUMBER = /^(?=[ \d]{6}\t| ?\d{7,}\t) *\d+\t/;

/** `read`'s line numbers ("    12\t") copied in front of every line, taken out; null if they aren't there. */
function withoutLineNumbers(s: string): string | null {
  const lines = s.split(/\r?\n/);
  const nonEmpty = lines.filter((l, i) => l !== "" || i < lines.length - 1);
  if (!nonEmpty.length || !nonEmpty.every((l) => READ_NUMBER.test(l))) return null;
  const nl = s.includes("\r\n") ? "\r\n" : "\n";
  return lines.map((l) => l.replace(READ_NUMBER, "")).join(nl);
}

interface LineSpan {
  start: number;
  end: number;
}

function lineSpans(text: string): LineSpan[] {
  const out: LineSpan[] = [];
  let start = 0;
  for (;;) {
    const at = text.indexOf("\n", start);
    if (at === -1) {
      out.push({ start, end: text.length });
      return out;
    }
    out.push({ start, end: at > start && text[at - 1] === "\r" ? at - 1 : at });
    start = at + 1;
  }
}

const indentOf = (line: string): string => /^[ \t]*/.exec(line)![0];

function looseMatch(text: string, old: string, next: string, replaceAll: boolean, crlf: boolean): EditApplied | EditRefused | null {
  const want = old.split(/\r?\n/);
  if (want.length > 1 && want[want.length - 1] === "") want.pop();
  const wanted = want.map(plainLine);
  if (!wanted.some(Boolean)) return null;
  const spans = lineSpans(text);
  const lineText = (i: number): string => text.slice(spans[i]!.start, spans[i]!.end);
  const found: number[] = [];
  for (let i = 0; i + wanted.length <= spans.length; i++) {
    let all = true;
    for (let j = 0; j < wanted.length; j++) {
      if (plainLine(lineText(i + j)) !== wanted[j]) {
        all = false;
        break;
      }
    }
    if (all) {
      found.push(i);
      i += wanted.length - 1;
    }
  }
  if (!found.length) return null;
  if (found.length > 1 && !replaceAll)
    return manyPlaces(
      text,
      found.map((i) => spans[i]!.start),
      true,
    );
  // The match ends where its last line does (its line break stays), so a replacement given with a final line break
  // loses it; and it takes the file's indentation where old_string had another.
  let put = /\r?\n$/.test(old) ? next.replace(/\r?\n$/, "") : next;
  const given = indentOf(want[0]!);
  const actual = indentOf(lineText(found[0]!));
  if (given !== actual) {
    const putLines = put.split(/\r?\n/);
    if (putLines.every((l) => !l.trim() || l.startsWith(given))) {
      put = putLines.map((l) => (l.trim() ? actual + l.slice(given.length) : l)).join(crlf ? "\r\n" : "\n");
    }
  }
  const replaced = replaceSpans(
    text,
    found.map((i): [number, number] => [spans[i]!.start, spans[i + wanted.length - 1]!.end]),
    put,
  );
  return {
    ok: true,
    text: replaced.text,
    count: found.length,
    lines: replaced.lines,
    how: "matched ignoring differences in whitespace",
    size: countLines(put),
  };
}

const tokens = (line: string): Set<string> => new Set(line.toLowerCase().match(/[a-z0-9_]+/g) ?? []);

function similarity(a: Set<string>, b: Set<string>, la: string, lb: string): number {
  if (!a.size || !b.size) return !a.size && !b.size && plainLine(la) === plainLine(lb) && plainLine(la) ? 0.3 : 0;
  let common = 0;
  for (const t of a) if (b.has(t)) common++;
  return (2 * common) / (a.size + b.size);
}

/** The lines of `text` most like `old` (by the words they share, line for line), numbered; empty if nothing is alike. */
export function closestLines(text: string, old: string): string {
  const fileLines = text.split(/\r?\n/);
  const oldLines = old.split(/\r?\n/).filter((l) => l.trim());
  if (!oldLines.length) return "";
  const probe = oldLines.slice(0, 8);
  const probeTokens = probe.map(tokens);
  const fileTokens = fileLines.map(tokens);
  let best = 0;
  let at = -1;
  for (let i = 0; i < fileLines.length; i++) {
    let score = 0;
    for (let j = 0; j < probe.length && i + j < fileLines.length; j++) score += similarity(fileTokens[i + j]!, probeTokens[j]!, fileLines[i + j]!, probe[j]!);
    if (score > best) {
      best = score;
      at = i;
    }
  }
  if (at === -1 || best < 0.3) return "";
  const from = Math.max(0, at - 2);
  const to = Math.min(fileLines.length, at + Math.min(oldLines.length, 24) + 2);
  return numberLines(fileLines.slice(from, to), from + 1);
}

export function applyEdit(text: string, oldString: string, newString: string, replaceAll = false): EditApplied | EditRefused {
  if (oldString === "") return refuse("old_string is empty. To create a file, or replace all of it, use write.", "bad_args");
  if (oldString === newString) return refuse("old_string and new_string are the same: nothing would change.", "bad_args");
  // A file whose lines end in CRLF keeps them.
  const crlf = text.includes("\r\n");
  const toFile = (s: string): string => (crlf ? s.replace(/\r?\n/g, "\r\n") : s);
  let old = toFile(oldString);
  let next = toFile(newString);

  const exact = (o: string, n: string, how: string | null): EditApplied | EditRefused | null => {
    const spans = exactSpans(text, o);
    if (!spans.length) return null;
    if (spans.length > 1 && !replaceAll)
      return manyPlaces(
        text,
        spans.map(([s]) => s),
        false,
      );
    const replaced = replaceSpans(text, spans, n);
    return { ok: true, text: replaced.text, count: spans.length, lines: replaced.lines, how, size: countLines(n) };
  };

  const first = exact(old, next, null);
  if (first) return first;
  const unnumbered = withoutLineNumbers(old);
  if (unnumbered !== null) {
    old = unnumbered;
    next = withoutLineNumbers(next) ?? next;
    const again = exact(old, next, "found once the line numbers copied from read were taken out");
    if (again) return again;
  }
  const loose = looseMatch(text, old, next, replaceAll, crlf);
  if (loose) return loose;

  const already = next.trim() ? text.indexOf(next.trim()) : -1;
  const done = already !== -1 ? ` (new_string is already in the file, at line ${lineAt(text, already)}: the change may have been made already)` : "";
  const near = closestLines(text, old);
  return refuse(
    `old_string was not found in the file${done}.${near ? `\nThe lines most like it:\n${near}\n` : " "}Read the file again and copy old_string exactly as it is there, without the line numbers read shows.`,
    "no_match",
  );
}

/** The lines around a change, numbered as read numbers them (at most 40). */
export function snippetAround(text: string, line: number, size: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const from = Math.max(1, line - 3);
  const to = Math.min(lines.length, line + Math.max(size, 1) + 2, from + 39);
  return numberLines(lines.slice(from - 1, to), from);
}
