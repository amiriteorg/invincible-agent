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

/** A command the task shows: a fenced block or an inline code span (an indented line may be a list's prose). */
const CODE = /```[\s\S]*?```|`[^`\n]+`/g;

/** A command that builds a program: a compiler or a build tool. */
const BUILDS =
  /(?:^|[\s;&|(])(?:cc|gcc|g\+\+|c\+\+|clang|clang\+\+|rustc|cargo|go\s+build|make|cmake|javac|ghc|ocamlopt|ocamlfind|nim|zig\s+build-exe|swiftc|kotlinc|fpc|gfortran)(?=[\s;&|)]|$)/;

/**
 * The programs a command the task shows builds and runs, which `text` mentions only inside such a command, never in
 * its prose nor alone in a code span of their own: `rustc /app/x/main.rs && /app/x/main 3` builds /app/x/main without
 * naming it as an output, and an agent told it is missing builds it and leaves a file the task didn't ask for. A
 * program counts as built when its span runs a compiler or build tool, or holds its own source (/app/x/main beside
 * /app/x/main.rs). A path with an extension, or one no shown command builds (`cat /app/answer`, `/usr/local/bin/tool
 * --version`: a deliverable, or something there already), is never left out.
 */
export function commandOnlyPaths(text: string): string[] {
  const spans = [...text.matchAll(CODE)].map((m) => ({
    start: m.index,
    end: m.index + m[0].length,
    code: m[0],
    body: m[0].replace(/^`+|`+$/g, "").trim(),
  }));
  const named = new Set<string>();
  const built = new Set<string>();
  for (const match of text.matchAll(PATH)) {
    const path = match[0].replace(/[.,;:!?]+$/, "").replace(/\/+$/, "");
    const span = spans.find((s) => match.index >= s.start && match.index < s.end);
    if (span === undefined || span.body.replace(/[.,;:!?/]+$/, "") === path) {
      named.add(path);
      continue;
    }
    const base = path.split("/").pop() ?? "";
    if (/\.[\w+-]+$/.test(base)) continue;
    const ownSource = new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[A-Za-z0-9+]+(?![\\w/])`).test(span.code);
    if (BUILDS.test(span.body) || ownSource) built.add(path);
  }
  return [...built].filter((path) => !named.has(path));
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
