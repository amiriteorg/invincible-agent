/**
 * glob and grep: ripgrep when it is installed (fast, and it skips what .gitignore ignores), otherwise a JavaScript
 * walk that skips .git and node_modules. Results are capped, sorted, and given relative to the working directory.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { globToRegExp } from "../util/glob.ts";
import { formatInt, plural, truncateMiddle } from "../util/text.ts";
import { checkAccess, isDirectory, notFound, resolvePath } from "./paths.ts";
import { fail, ok, type Tool, type ToolContext } from "./types.ts";

const GLOB_MAX = 300;
const GREP_MAX_LINES = 250;
const GREP_MAX_CHARS = 30_000;
const WALK_MAX_FILES = 100_000;
const SKIP_DIRS = new Set([".git", "node_modules", ".hg", ".svn"]);

let rgPath: string | null | undefined;

/** ripgrep's path, or null without it. INVINCIBLE_AGENT_NO_RG=1 makes the tools use their fallback (for tests). */
export function ripgrep(): string | null {
  if (process.env.INVINCIBLE_AGENT_NO_RG === "1") return null;
  if (rgPath === undefined) {
    const probe = spawnSync("rg", ["--version"], { encoding: "utf8", timeout: 5000 });
    rgPath = probe.status === 0 ? "rg" : null;
  }
  return rgPath;
}

function runRg(
  args: string[],
  cwd: string,
  signal: AbortSignal,
  timeoutMs = 30_000,
): Promise<{ code: number | null; stdout: string; stderr: string; cut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(ripgrep()!, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let cut = false;
    const limit = 2_000_000;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      if (stdout.length < limit) stdout += d;
      else if (!cut) {
        cut = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (d: string) => {
      if (stderr.length < 20_000) stderr += d;
    });
    const timer = setTimeout(() => {
      cut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const onAbort = (): void => {
      child.kill("SIGKILL");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 2, stdout, stderr: error.message, cut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, cut });
    });
  });
}

/** Every file under `dir`, as paths relative to it, skipping version-control and dependency folders unless asked. */
function walk(dir: string, includeSkipped: boolean): { files: string[]; capped: boolean } {
  const files: string[] = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!includeSkipped && SKIP_DIRS.has(entry.name)) continue;
        stack.push(path);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        files.push(path);
        if (files.length >= WALK_MAX_FILES) return { files, capped: true };
      }
    }
  }
  return { files, capped: false };
}

const mentionsSkipped = (pattern: string): boolean => /(^|\/)(node_modules|\.git)(\/|$)/.test(pattern);

/** Where a search starts: a folder (or file) inside the working directory, checked. */
async function searchRoot(ctx: ToolContext, raw: unknown): Promise<{ abs: string; display: string } | { error: string }> {
  const given = typeof raw === "string" && raw.trim() ? raw : ".";
  const path = resolvePath(ctx.root, given);
  const denied = await checkAccess(ctx, path, false);
  if (denied) return { error: denied };
  try {
    statSync(path.abs);
  } catch {
    return { error: notFound(ctx, given, path) };
  }
  return { abs: path.abs, display: path.display };
}

const fromRoot = (ctx: ToolContext, base: string, rel: string): string => relative(ctx.root, join(base, rel)) || ".";

export const globTool: Tool = {
  name: "glob",
  description: `Find files by name pattern: "**/*.ts", "src/**/test_*.py", "*.json" (a pattern without a slash matches names at any depth). Paths come back relative to the working directory, sorted, at most ${GLOB_MAX}. Files ignored by .gitignore, .git and node_modules are skipped unless the pattern names them.`,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "The glob pattern." },
      path: { type: "string", description: "The folder to search in (default: the working directory)." },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  readOnly: true,
  kind: "search",
  aliases: ["findfiles", "listfiles", "globfiles", "filesearch", "find", "findfile", "filefind", "globsearch"],
  argAliases: {
    glob: "pattern",
    globpattern: "pattern",
    filepattern: "pattern",
    query: "pattern",
    name: "pattern",
    namepattern: "pattern",
    dir: "path",
    directory: "path",
    root: "path",
    cwd: "path",
    folder: "path",
    searchpath: "path",
    targetdirectory: "path",
    basedir: "path",
  },
  title: (args) => `Find ${String(args.pattern ?? "")}`,
  async run(args, ctx) {
    const pattern = String(args.pattern).trim();
    if (!pattern) return fail("The pattern is empty.");
    const root = await searchRoot(ctx, args.path);
    if ("error" in root) return fail(root.error);
    if (!isDirectory(root.abs)) return fail(`${root.display} is a file, not a folder.`);
    let paths: string[];
    let capped = false;
    const rg = ripgrep();
    if (rg) {
      const rgArgs = ["--files", "--hidden", "--glob", "!.git", "--glob", pattern];
      if (mentionsSkipped(pattern)) rgArgs.push("--no-ignore");
      else rgArgs.push("--glob", "!node_modules");
      const result = await runRg(rgArgs, root.abs, ctx.signal);
      if (result.code !== 0 && result.code !== 1) return fail(`glob failed: ${result.stderr.trim() || `ripgrep exited with ${result.code}`}`);
      paths = result.stdout.split("\n").filter(Boolean);
      capped = result.cut;
    } else {
      const re = globToRegExp(pattern);
      const walked = walk(root.abs, mentionsSkipped(pattern));
      paths = walked.files.filter((f) => re.test(f));
      capped = walked.capped;
    }
    const all = paths.map((p) => fromRoot(ctx, root.abs, p.replace(/^\.\//, ""))).sort();
    if (!all.length) return ok(`No files match ${pattern}${root.display !== "." ? ` in ${root.display}` : ""}.`);
    const shown = all.slice(0, GLOB_MAX);
    const more =
      all.length > GLOB_MAX || capped
        ? `\n(${all.length > GLOB_MAX ? `${formatInt(all.length - GLOB_MAX)} more not shown` : "the search stopped early"}: narrow the pattern or the path.)`
        : "";
    return ok(`${plural(all.length, "file")}${capped ? " or more" : ""}:\n${shown.join("\n")}${more}`);
  },
};

function isBinaryFile(abs: string): boolean {
  let fd: number;
  try {
    fd = openSync(abs, "r");
  } catch {
    return true;
  }
  try {
    const buf = Buffer.alloc(4096);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

function grepFallback(
  root: string,
  rootIsFile: boolean,
  re: RegExp,
  options: { glob: RegExp | null; context: number; filesOnly: boolean; includeSkipped: boolean },
): { lines: string[]; capped: boolean } {
  const files = rootIsFile ? { files: [""], capped: false } : walk(root, options.includeSkipped);
  const out: string[] = [];
  for (const rel of files.files.sort()) {
    if (options.glob && rel && !options.glob.test(rel)) continue;
    const abs = rel ? join(root, rel) : root;
    let size: number;
    try {
      size = statSync(abs).size;
    } catch {
      continue;
    }
    if (size > 5 * 1024 * 1024 || isBinaryFile(abs)) continue;
    let text: string;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      if (re.test(lines[i]!)) hits.push(i);
    }
    if (!hits.length) continue;
    const name = rel || abs;
    if (options.filesOnly) {
      out.push(name);
    } else {
      const shown = new Set<number>();
      for (const h of hits) for (let k = Math.max(0, h - options.context); k <= Math.min(lines.length - 1, h + options.context); k++) shown.add(k);
      let last = -2;
      for (const k of [...shown].sort((a, b) => a - b)) {
        if (options.context && last !== -2 && k !== last + 1) out.push("--");
        const line = lines[k]!.length > 400 ? `${lines[k]!.slice(0, 400)} […]` : lines[k]!;
        out.push(`${name}${hits.includes(k) ? ":" : "-"}${k + 1}${hits.includes(k) ? ":" : "-"}${line}`);
        last = k;
      }
    }
    if (out.length > GREP_MAX_LINES * 4) return { lines: out, capped: true };
  }
  return { lines: out, capped: files.capped };
}

export const grepTool: Tool = {
  name: "grep",
  description: `Search file contents with a regular expression (ripgrep syntax). Matches come back as path:line:text, relative to the working directory, at most ${GREP_MAX_LINES} lines. Narrow with glob ("*.py") or path; files_only lists just the files. Files ignored by .gitignore, .git and node_modules are skipped.`,
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "The regular expression." },
      path: { type: "string", description: "A folder or file to search (default: the working directory)." },
      glob: { type: "string", description: 'Only files whose names match this glob, e.g. "*.ts" or "src/**/*.go".' },
      ignore_case: { type: "boolean", description: "Match without regard to case." },
      context: { type: "integer", minimum: 0, maximum: 20, description: "Lines to show before and after each match." },
      files_only: { type: "boolean", description: "List only the files that match." },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  readOnly: true,
  kind: "search",
  aliases: [
    "search",
    "searchfiles",
    "grepsearch",
    "ripgrep",
    "rg",
    "codesearch",
    "findinfiles",
    "searchcode",
    "searchtext",
    "textsearch",
    "searchcontent",
    "searchfilecontent",
  ],
  argAliases: {
    regex: "pattern",
    query: "pattern",
    search: "pattern",
    q: "pattern",
    text: "pattern",
    searchterm: "pattern",
    expression: "pattern",
    searchpattern: "pattern",
    dir: "path",
    directory: "path",
    folder: "path",
    searchpath: "path",
    file: "path",
    filepath: "path",
    targetdirectory: "path",
    include: "glob",
    includes: "glob",
    fileglob: "glob",
    files: "glob",
    filepattern: "glob",
    globpattern: "glob",
    filter: "glob",
    type: "glob",
    caseinsensitive: "ignore_case",
    ignorecase: "ignore_case",
    insensitive: "ignore_case",
    i: "ignore_case",
    nocase: "ignore_case",
    contextlines: "context",
    c: "context",
    around: "context",
    fileswithmatches: "files_only",
    onlyfiles: "files_only",
    listfiles: "files_only",
    filesonly: "files_only",
    l: "files_only",
    outputmode: "files_only",
  },
  normalize(args, repairs) {
    const out = { ...args };
    // Claude Code's output_mode: "files_with_matches" | "content" | "count".
    if (typeof out.files_only === "string") {
      out.files_only = /files/.test(out.files_only);
      repairs.push("read output_mode as files_only");
    }
    // A file type ("py", as ripgrep's --type takes it) as a glob.
    if (typeof out.glob === "string" && /^[a-z0-9]{1,5}$/.test(out.glob)) {
      out.glob = `*.${out.glob}`;
      repairs.push("read a file type as a glob");
    }
    return out;
  },
  title: (args) => `Search for ${String(args.pattern ?? "")}`,
  async run(args, ctx) {
    const pattern = String(args.pattern);
    if (!pattern) return fail("The pattern is empty.");
    const root = await searchRoot(ctx, args.path);
    if ("error" in root) return fail(root.error);
    const glob = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : null;
    const context = typeof args.context === "number" ? args.context : 0;
    const filesOnly = args.files_only === true;
    const ignoreCase = args.ignore_case === true;
    const rootIsFile = !isDirectory(root.abs);
    let lines: string[];
    let capped = false;
    const rg = ripgrep();
    if (rg) {
      const rgArgs = ["--line-number", "--no-heading", "--color=never", "--hidden", "--glob", "!.git", "--max-columns=400", "--max-columns-preview"];
      if (ignoreCase) rgArgs.push("--ignore-case");
      if (context) rgArgs.push("--context", String(context));
      if (filesOnly) rgArgs.push("--files-with-matches");
      if (glob) rgArgs.push("--glob", glob);
      if (glob && mentionsSkipped(glob)) rgArgs.push("--no-ignore");
      else if (!mentionsSkipped(root.display)) rgArgs.push("--glob", "!node_modules");
      if (rootIsFile) rgArgs.push("--with-filename");
      rgArgs.push("--regexp", pattern, "--", rootIsFile ? root.abs : ".");
      const result = await runRg(rgArgs, rootIsFile ? ctx.root : root.abs, ctx.signal);
      if (result.code === 2 && !result.stdout) return fail(`grep failed: ${result.stderr.trim()}`);
      capped = result.cut;
      lines = result.stdout.split("\n").filter(Boolean);
      if (!rootIsFile) {
        lines = lines.map((line) => {
          if (line === "--") return line;
          const m = /^(?:\.\/)?(.*?)([:-]\d+[:-]|$)/.exec(line);
          if (!m) return line;
          return `${fromRoot(ctx, root.abs, m[1]!)}${line.slice(m[0].length - m[2]!.length)}`;
        });
      } else {
        lines = lines.map((line) => (line.startsWith(root.abs) ? `${root.display}${line.slice(root.abs.length)}` : line));
      }
      if (!filesOnly && !context) lines.sort(byPathThenLine);
      else if (filesOnly) lines.sort();
    } else {
      let re: RegExp;
      try {
        re = new RegExp(pattern, ignoreCase ? "i" : "");
      } catch (error) {
        return fail(`The pattern isn't a valid regular expression: ${(error as Error).message}`);
      }
      const found = grepFallback(root.abs, rootIsFile, re, {
        glob: glob ? globToRegExp(glob) : null,
        context,
        filesOnly,
        includeSkipped: glob ? mentionsSkipped(glob) : false,
      });
      capped = found.capped;
      lines = found.lines.map((line) => {
        if (line === "--") return line;
        if (rootIsFile) return line.startsWith(root.abs) ? `${root.display}${line.slice(root.abs.length)}` : line;
        const m = /^(.*?)([:-]\d+[:-]|$)/.exec(line);
        return m ? `${fromRoot(ctx, root.abs, m[1]!)}${line.slice(m[0].length - m[2]!.length)}` : line;
      });
    }
    if (!lines.length) return ok(`No matches for ${pattern}${glob ? ` in ${glob}` : ""}${root.display !== "." ? ` under ${root.display}` : ""}.`);
    const shown = lines.slice(0, GREP_MAX_LINES);
    const body = truncateMiddle(shown.join("\n"), GREP_MAX_CHARS).text;
    const more =
      lines.length > GREP_MAX_LINES || capped
        ? `\n(${lines.length > GREP_MAX_LINES ? `${formatInt(lines.length - GREP_MAX_LINES)} more lines not shown` : "the search stopped early"}: narrow it with glob, path or a more specific pattern.)`
        : "";
    return ok(`${body}${more}`);
  },
};

/** path:line:text sorted by path, then by line number. */
function byPathThenLine(a: string, b: string): number {
  const ma = /^(.*?):(\d+):/.exec(a);
  const mb = /^(.*?):(\d+):/.exec(b);
  if (!ma || !mb) return a < b ? -1 : a > b ? 1 : 0;
  if (ma[1] !== mb[1]) return ma[1]! < mb[1]! ? -1 : 1;
  return Number(ma[2]) - Number(mb[2]);
}
