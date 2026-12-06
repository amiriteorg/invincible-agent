/**
 * The paths a task names, for the harness to say at the end of a run which of them don't exist (an output never
 * written). Only absolute paths under a top-level folder that exists count (/app/move.txt, /tmp/out/): a relative name
 * may be an example ("e.g. foo.txt"), and a wrong reminder costs a turn.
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

/** The paths `task` names that don't exist, at most eight. */
export const missingPaths = (task: string, exists: (path: string) => boolean = existsSync): string[] => namedPaths(task, exists).filter((path) => !exists(path)).slice(0, 8);
