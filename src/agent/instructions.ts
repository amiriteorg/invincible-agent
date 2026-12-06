/**
 * A project's instruction files, as the other coding agents read them: AGENTS.md, or CLAUDE.md in a folder that has no
 * AGENTS.md. They are taken from the repository's root (the nearest folder above the working directory holding .git;
 * the working directory itself outside a repository) down to the working directory, then from the folders below it.
 * They join the system prompt, within a size budget; past it, the rest are named so the model can read them.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/** The names read, in order of preference within one folder. */
export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;
/** At most this much instruction text joins the prompt (as Codex's default project_doc_max_bytes). */
export const INSTRUCTIONS_MAX_BYTES = 32 * 1024;
/** Folders below the working directory searched for more, at most. */
const MAX_DIRS = 500;
/** Folders never searched below the working directory (dot-folders aren't either): dependencies, builds, caches. */
const SKIPPED = new Set(["node_modules", "__pycache__", "venv", "site-packages", "dist", "build", "target", "vendor", "third_party"]);

export interface InstructionFile {
  /** Its path from the working directory: "AGENTS.md", "../AGENTS.md", "packages/web/AGENTS.md". */
  path: string;
  /** The folder below the working directory it applies to, or null for the working directory and the folders above it. */
  scope: string | null;
  text: string;
  /** Cut to fit the budget. */
  truncated: boolean;
}

export interface ProjectInstructions {
  files: InstructionFile[];
  /** Files past the budget: named, not read. */
  unread: string[];
}

/** The folder's instruction file: AGENTS.md, else CLAUDE.md; null if neither is a readable file. */
function instructionFile(dir: string): string | null {
  for (const name of INSTRUCTION_FILES) {
    const path = join(dir, name);
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // not there
    }
  }
  return null;
}

/** The repository's root above `cwd` (the nearest folder holding .git), or `cwd` outside a repository. */
function repositoryRoot(cwd: string): string {
  for (let dir = cwd; ; dir = dirname(dir)) {
    try {
      statSync(join(dir, ".git"));
      return dir;
    } catch {
      // keep looking
    }
    if (dirname(dir) === dir) return cwd;
  }
}

/** The folders from the repository's root down to `cwd`, the root first. */
function chain(cwd: string): string[] {
  const root = repositoryRoot(cwd);
  const dirs = [cwd];
  for (let dir = cwd; dir !== root; ) {
    dir = dirname(dir);
    dirs.unshift(dir);
  }
  return dirs;
}

/** Instruction files in the folders below `cwd`, the shallower first, by name within a level; symlinked folders aren't followed. */
function below(cwd: string): string[] {
  const found: string[] = [];
  let level = [cwd];
  let visited = 0;
  while (level.length && visited < MAX_DIRS) {
    const next: string[] = [];
    for (const dir of level) {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const subdirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIPPED.has(e.name))
        .map((e) => e.name)
        .sort();
      for (const name of subdirs) {
        if (++visited > MAX_DIRS) break;
        const sub = join(dir, name);
        const file = instructionFile(sub);
        if (file) found.push(file);
        next.push(sub);
      }
    }
    level = next;
  }
  return found;
}

/** Text cut to at most `bytes` of UTF-8, at a line's end where one is near. */
function cut(text: string, bytes: number): string {
  let out = Buffer.from(text, "utf8").subarray(0, bytes).toString("utf8").replace(/�$/, "");
  const lastLine = out.lastIndexOf("\n");
  if (lastLine > out.length / 2) out = out.slice(0, lastLine);
  return out;
}

/** The project's instruction files for a session in `cwd` (a real path): the chain from the root, then those below. */
export function findInstructions(cwd: string, maxBytes = INSTRUCTIONS_MAX_BYTES): ProjectInstructions {
  const files: InstructionFile[] = [];
  const unread: string[] = [];
  const seen = new Set<string>();
  let left = maxBytes;
  const nested = new Set(below(cwd));
  for (const path of [...chain(cwd).map(instructionFile), ...nested]) {
    if (!path) continue;
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const shown = relative(cwd, path).split(sep).join("/") || path;
    const scope = nested.has(path) ? relative(cwd, dirname(path)).split(sep).join("/") : null;
    if (left < 512) {
      unread.push(shown);
      continue;
    }
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (!text.trim()) continue;
    const size = Buffer.byteLength(text, "utf8");
    const truncated = size > left;
    if (truncated) text = cut(text, left);
    left -= Math.min(size, left);
    files.push({ path: shown, scope, text, truncated });
  }
  return { files, unread };
}
