/**
 * A project's instruction files, as the other coding agents read them: AGENTS.md, or CLAUDE.md in a folder that has no
 * AGENTS.md. Those from the repository's root (the nearest folder above the working directory holding .git; the
 * working directory itself outside a repository) down to the working directory join the system prompt, within a size
 * budget; past it, the rest are named so the model can read them. Those in the folders below are only named, for the
 * model to read when it works there: they may be anything (a test fixture, an example, someone else's code), and
 * aren't the project's instructions to the agent.
 *
 * A repository is untrusted: a file whose real path is outside the repository (a link to /etc/…, to a key) is never
 * read, nor named; and no file is read past the budget, however large it is.
 */
import { closeSync, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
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
  /** Its path from the working directory: "AGENTS.md", "../AGENTS.md". */
  path: string;
  text: string;
  /** Cut to fit the budget. */
  truncated: boolean;
}

export interface ProjectInstructions {
  /** The files from the repository's root down to the working directory, read into the prompt, the root's first. */
  files: InstructionFile[];
  /** Files of that chain past the budget: named, not read. */
  unread: string[];
  /** Files in the folders below the working directory: named, not read, shallower first. */
  nested: string[];
  /** Files not read nor named, with why: "AGENTS.md (links outside the repository)". */
  skipped: string[];
}

/** The folder's instruction file: AGENTS.md, else CLAUDE.md; null if neither is a file (a link to one counts). */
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

/** The folders from `root` down to `cwd`, the root first. */
function chain(root: string, cwd: string): string[] {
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

/** The start of a file, at most `max` bytes of it read, and its whole size. */
function readStart(path: string, max: number): { text: string; size: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, max));
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return { text: buf.subarray(0, read).toString("utf8"), size };
  } finally {
    closeSync(fd);
  }
}

/** Text cut to at most `bytes` of UTF-8, at a line's end where one is near. */
function cut(text: string, bytes: number): string {
  let out = Buffer.from(text, "utf8").subarray(0, bytes).toString("utf8").replace(/�$/, "");
  const lastLine = out.lastIndexOf("\n");
  if (lastLine > out.length / 2) out = out.slice(0, lastLine);
  return out;
}

/** The project's instruction files for a session in `cwd`: the chain from the root read, those below named. */
export function findInstructions(cwd: string, maxBytes = INSTRUCTIONS_MAX_BYTES): ProjectInstructions {
  const found: ProjectInstructions = { files: [], unread: [], nested: [], skipped: [] };
  const root = repositoryRoot(cwd);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return found;
  }
  const shown = (path: string): string => relative(cwd, path).split(sep).join("/") || path;
  /** The file's real path when it is inside the repository; null (and said why) when it isn't, or can't be resolved. */
  const inside = (path: string): string | null => {
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      return null;
    }
    if (real === realRoot || real.startsWith(realRoot + sep)) return real;
    found.skipped.push(`${shown(path)} (links outside the repository)`);
    return null;
  };
  const seen = new Set<string>();
  let left = maxBytes;
  for (const path of chain(root, cwd).map(instructionFile)) {
    if (!path) continue;
    const real = inside(path);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    if (left < 512) {
      found.unread.push(shown(path));
      continue;
    }
    let start: { text: string; size: number };
    try {
      // The real path, checked above: a link swapped for another since can't lead elsewhere.
      start = readStart(real, left);
    } catch {
      continue;
    }
    if (!start.text.trim()) continue;
    const truncated = start.size > left;
    const text = truncated ? cut(start.text, left) : start.text;
    left -= Buffer.byteLength(text, "utf8");
    found.files.push({ path: shown(path), text, truncated });
  }
  for (const path of below(cwd)) {
    const real = inside(path);
    if (!real || seen.has(real)) continue;
    seen.add(real);
    found.nested.push(shown(path));
  }
  return found;
}
