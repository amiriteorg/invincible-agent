/**
 * The paths a task names, for the harness to say at the end of a run which of them don't exist (an output never
 * written). Only absolute paths under a top-level folder that exists count (/app/move.txt, /tmp/out/): a relative name
 * may be an example ("e.g. foo.txt"), and a wrong reminder costs a turn. Nor do the outputs of the commands the task
 * shows (`gcc main.c -o /app/prog`, `cmd > /app/out.txt`): those commands make them, and an agent told to make one
 * leaves a file the task didn't ask for. Nor a path the task mentions only inside such a command (commandOnlyPaths).
 */
import { existsSync } from "node:fs";

/** A slash not inside a word, a URL or a home path, then path segments. */
const PATH = /(?<![\w.:/~$@%+-])\/(?:[\w.+@%-]+\/)*[\w.+@%-]+\/?/g;

/** The absolute paths in `text` whose top-level folder exists, in order, each once, trailing punctuation dropped. */
export function namedPaths(text: string, exists: (path: string) => boolean = existsSync): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(PATH)) {
    const path = match[0].replace(/[.,;:!?]+$/, "").replace(/\/+$/, "");
    const top = path.split("/")[1];
    if (!top || out.includes(path) || !exists(`/${top}`)) continue;
    out.push(path);
  }
  return out;
}

/** A path a command writes: after -o (spaced or joined), --output or --out (= or a space), or a redirection (>, >>). */
const OUTPUT = /(?:^|[\s`'"(;|&])(?:-o\s*|--out(?:put)?(?:=|\s+)|>>?\s*)(\/(?:[\w.+@%-]+\/)*[\w.+@%-]+)/g;

/** The absolute paths the commands shown in `text` write, each once: their outputs, which those commands make. */
export function commandOutputs(text: string): string[] {
  return [...new Set([...text.matchAll(OUTPUT)].map((match) => match[1]!.replace(/[.,;:!?]+$/, "")))];
}

/** A command the task shows: a fenced block, an indented line, or an inline code span. */
const CODE = /```[\s\S]*?```|^(?: {4}|\t).*$|`[^`\n]+`/gm;

/**
 * The absolute paths without an extension that `text` mentions only inside the commands it shows, never in its prose
 * nor alone in a code span of their own: the programs a shown command builds or runs (`rustc /app/x/main.rs && /app/x/main 3` builds /app/x/main without
 * naming it as an output). "Save it to `/app/out.txt`" names a deliverable; "I can run `build && /app/x/main`" says
 * what the user will do, and an agent told to make that binary leaves a file the task didn't ask for.
 */
export function commandOnlyPaths(text: string): string[] {
  const spans = [...text.matchAll(CODE)].map((m) => ({ start: m.index, end: m.index + m[0].length, body: m[0].replace(/^`+|`+$/g, "").trim() }));
  const named = new Set<string>();
  const inCommands = new Set<string>();
  for (const match of text.matchAll(PATH)) {
    const path = match[0].replace(/[.,;:!?]+$/, "").replace(/\/+$/, "");
    const span = spans.find((s) => match.index >= s.start && match.index < s.end);
    if (span === undefined || span.body.replace(/[.,;:!?/]+$/, "") === path) named.add(path);
    else inCommands.add(path);
  }
  // Only a path without an extension: a built program (/app/x/main). A file with one (/app/solve.py) named only in a
  // command may well be the deliverable ("it must run as `python /app/solve.py`"), so it is still named.
  return [...inCommands].filter((path) => !named.has(path) && !/\.[\w+-]+$/.test(path.split("/").pop() ?? ""));
}

/**
 * The paths `task` names that don't exist, at most eight: not the outputs of the commands it shows, nor a path it
 * mentions only inside those commands.
 */
export function missingPaths(task: string, exists: (path: string) => boolean = existsSync): string[] {
  const made = new Set([...commandOutputs(task), ...commandOnlyPaths(task)]);
  return namedPaths(task, exists)
    .filter((path) => !made.has(path) && !exists(path))
    .slice(0, 8);
}
