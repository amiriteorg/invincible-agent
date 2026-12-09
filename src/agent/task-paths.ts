/**
 * The paths a task names, for the harness to say at the end of a run which of them don't exist (an output never
 * written). Only absolute paths under a top-level folder that exists count (/app/move.txt, /tmp/out/): a relative name
 * may be an example ("e.g. foo.txt"), and a wrong reminder costs a turn. Nor do the outputs of the commands the task
 * shows (`gcc main.c -o /app/prog`, `cmd > /app/out.txt`): those commands make them, and an agent told to make one
 * leaves a file the task didn't ask for.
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

/** The paths `task` names that don't exist, at most eight: not the outputs of the commands it shows. */
export function missingPaths(task: string, exists: (path: string) => boolean = existsSync): string[] {
  const made = new Set(commandOutputs(task));
  return namedPaths(task, exists)
    .filter((path) => !made.has(path) && !exists(path))
    .slice(0, 8);
}
