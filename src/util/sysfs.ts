/**
 * Reading the system's own files (/proc, /sys) at best effort: a file that is missing or can't be read is null, never
 * an error, so a limit the agent can't read is one it doesn't report.
 */
import { readFileSync } from "node:fs";

export type ReadText = (path: string) => string | null;

export const readSystemFile: ReadText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};
