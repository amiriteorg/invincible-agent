/**
 * The check before a command that commits or pushes: what it could send out is searched for credentials, values the
 * run knows are secret and tokens of a well-known format (util/secrets.ts). bash then refuses such a command, or in
 * ACP asks about it each time. What could go out, in each repository the command line works in:
 * - for a commit, the changes since HEAD, staged or not, and the files git doesn't ignore and doesn't track yet (git
 *   add -A would take them): a commit could take any of these;
 * - for a push, the commits it sends that no remote-tracking branch has (HEAD's, or its refspecs' sources).
 * Only added lines are searched: a credential taken out isn't one going out. git itself runs none of the programs the
 * repository names (SAFE, noFilters). A guard against mistakes, not a sandbox: a commit or push made by a script, an
 * alias or another program, or in a repository the same line creates, isn't seen.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { preview } from "../util/text.ts";
import { commandsIn } from "./approval.ts";

const GIT_TIMEOUT_MS = 20_000;
/** At most this much of a diff or a log is read; what was read is checked. */
const MAX_DIFF_BYTES = 16 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_UNTRACKED_FILES = 2000;
const MAX_UNTRACKED_BYTES = 32 * 1024 * 1024;
const MAX_COMMITS = 200;
const MAX_FINDINGS = 20;

/** A credential found in what a command would send out: where, and of what kind (never the value). */
export interface Finding {
  /** The file, as the tools show paths: from the working directory where it is inside it. */
  file: string;
  line: number;
  kind: string;
  /** The commit, not yet pushed, that holds it. */
  commit?: string;
}

export interface GoingOut {
  /** What the command line does: "commit", "push", or "commit and push". */
  does: string;
  findings: Finding[];
}

/** git push's options that take their value as the next word. */
const PUSH_VALUES = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

/**
 * What a push sends, for git log: its refspecs' sources (HEAD when it names none), every branch for --all, the tags
 * for --tags. A refspec with no source (":branch", a delete) sends nothing.
 */
function pushSources(args: readonly string[]): string[] {
  if (args.some((a) => a === "--all" || a === "--mirror" || a === "--branches")) return ["--branches"];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (PUSH_VALUES.has(a)) i++;
    else if (!a.startsWith("-")) operands.push(a);
  }
  // The first operand is the remote; the rest are refspecs ([+]src[:dst]).
  const refspecs = operands.slice(1);
  const sources = refspecs.map((r) => r.replace(/^\+/, "").split(":")[0]!).filter((s) => s !== "");
  const tags = args.includes("--tags") || args.includes("--follow-tags") ? ["--tags"] : [];
  return [...(refspecs.length ? sources : ["HEAD"]), ...tags];
}

/** The git commands a line runs that send something out (what each push sends), and the folders it may run them in. */
function sends(command: string, cwd: string): { commit: boolean; push: string[] | null; dirs: string[] } {
  let commit = false;
  let push: string[] | null = null;
  const dirs = new Set<string>([cwd]);
  for (const { words } of commandsIn(command)) {
    const [name, sub, ...args] = words.map((w) => w.text);
    if (name === "git" && sub === "commit") commit = true;
    else if (name === "git" && sub === "push") push = [...new Set([...(push ?? []), ...pushSources(args)])];
    else if (name === "cd" || name === "pushd") {
      const target = words.slice(1).find((w) => !w.text.startsWith("-"));
      if (target && !/[$`*?[]/.test(target.bare) && !/^~[^/]/.test(target.bare)) {
        dirs.add(resolve(cwd, target.bare.startsWith("~") ? homedir() + target.text.slice(1) : target.text));
      }
    }
  }
  // git -C <folder>: commandsIn takes git's own options off, so they are read from the line itself.
  for (const m of command.matchAll(/\bgit\b[^\n;&|]*?\s-C\s+("[^"]*"|'[^']*'|[^\s;&|)]+)/g)) {
    dirs.add(resolve(cwd, m[1]!.replace(/^(["'])(.*)\1$/, "$2")));
  }
  return { commit, push, dirs: [...dirs] };
}

/** git's environment: where to find it, and the user's own settings (their ignore files); none of the agent's. */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
  for (const name of ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"]) if (process.env[name] !== undefined) env[name] = process.env[name];
  return env;
}

/**
 * Settings for every call, over the repository's own: no program it names runs. No fsmonitor, no hooks, no external
 * diff, no signature check (gpg.program) in a log; with diff and log, --no-ext-diff and --no-textconv keep its diff
 * drivers off, and --ignore-submodules=all keeps git out of submodules, whose settings these don't reach.
 */
const SAFE = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "log.showSignature=false",
  "-c",
  "core.quotePath=false",
];

/** git's output in `cwd`, at most `limit` bytes of it; null when it fails or doesn't finish. `more`: more settings. */
function git(args: string[], cwd: string, signal: AbortSignal, more: readonly string[] = [], limit = MAX_DIFF_BYTES): Promise<string | null> {
  return new Promise((done) => {
    let child;
    try {
      child = spawn("git", [...SAFE, ...more, "--no-pager", ...args], {
        cwd,
        env: gitEnv(),
        stdio: ["ignore", "pipe", "ignore"],
        signal,
        timeout: GIT_TIMEOUT_MS,
      });
    } catch {
      done(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    child.stdout.on("data", (d: Buffer) => {
      if (cut) return;
      if (size + d.length > limit) {
        chunks.push(d.subarray(0, limit - size));
        cut = true;
        child.kill();
        return;
      }
      chunks.push(d);
      size += d.length;
    });
    child.on("error", () => done(null));
    child.on("close", (code) => done(cut || code === 0 ? Buffer.concat(chunks).toString("utf8") : null));
  });
}

/**
 * Settings that turn off each filter driver the repository's config names (a .gitattributes filter=: git-lfs, a
 * clean or smudge command, a long-running process), which a diff of the working tree would otherwise run: the file is
 * read as it is (cat), and a failure isn't fatal.
 */
async function noFilters(top: string, signal: AbortSignal): Promise<string[]> {
  const names = await git(["config", "--null", "--name-only", "--get-regexp", "^filter\\."], top, signal);
  const drivers = new Set<string>();
  for (const key of (names ?? "").split("\u0000")) {
    const m = /^filter\.(.+)\.(clean|smudge|process|required)$/s.exec(key);
    if (m && !/[\n=]/.test(m[1]!)) drivers.add(m[1]!);
  }
  return [...drivers].flatMap((d) => [
    "-c",
    `filter.${d}.clean=cat`,
    "-c",
    `filter.${d}.smudge=cat`,
    "-c",
    `filter.${d}.process=`,
    "-c",
    `filter.${d}.required=false`,
  ]);
}

interface Line {
  /** From the repository's top. */
  file: string;
  line: number;
  text: string;
  commit?: string;
}

/** The lines a diff (-U0) adds, each with its file and its line in the new file. */
function addedLines(diff: string, commit?: string): Line[] {
  const out: Line[] = [];
  let file: string | null = null;
  let line = 0;
  let prev = "";
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ") && prev.startsWith("--- ")) {
      const name = raw.slice(4);
      file = name === "/dev/null" ? null : name.replace(/^"?b\//, "").replace(/"$/, "");
    } else if (raw.startsWith("@@ ")) {
      line = Number(/\+(\d+)/.exec(raw)?.[1] ?? 0);
    } else if (file !== null && raw.startsWith("+")) {
      out.push({ file, line, text: raw.slice(1), ...(commit ? { commit } : {}) });
      line++;
    }
    prev = raw;
  }
  return out;
}

/** The lines of the files git would add (listed NUL-separated): text files up to a size, the first ones only. */
function untrackedLines(top: string, list: string): Line[] {
  const out: Line[] = [];
  let read = 0;
  for (const file of list.split("\0").filter(Boolean).slice(0, MAX_UNTRACKED_FILES)) {
    const abs = join(top, file);
    let size: number;
    try {
      const st = statSync(abs);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    if (size > MAX_FILE_BYTES) continue;
    if (read + size > MAX_UNTRACKED_BYTES) break;
    read += size;
    const buf = Buffer.alloc(size);
    let fd: number;
    try {
      fd = openSync(abs, "r");
    } catch {
      continue;
    }
    try {
      readSync(fd, buf, 0, size, 0);
    } finally {
      closeSync(fd);
    }
    if (buf.subarray(0, 8192).includes(0)) continue;
    buf
      .toString("utf8")
      .split("\n")
      .forEach((text, i) => {
        out.push({ file, line: i + 1, text });
      });
  }
  return out;
}

/**
 * The credentials a command line would commit or push, or null: it commits and pushes nothing, or nothing it could
 * send out holds one. `find` names the credentials in a text; `cwd` is where the line runs; `root` the working
 * directory, which paths are shown from.
 */
export async function goingOut(command: string, cwd: string, root: string, find: (text: string) => string[], signal: AbortSignal): Promise<GoingOut | null> {
  const { commit, push, dirs } = sends(command, cwd);
  if (!commit && push === null) return null;
  const tops = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const top = await git(["rev-parse", "--show-toplevel"], dir, signal);
    if (top?.trim()) tops.add(top.trim());
  }
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const shown = (top: string, file: string): string => {
    const rel = relative(root, join(top, file));
    return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : join(top, file);
  };
  const check = (top: string, lines: Line[]): void => {
    for (const l of lines) {
      if (findings.length >= MAX_FINDINGS) return;
      for (const kind of find(l.text)) {
        const finding: Finding = { file: shown(top, l.file), line: l.line, kind, ...(l.commit ? { commit: l.commit } : {}) };
        const key = `${finding.commit ?? ""}\u0000${finding.file}\u0000${finding.line}\u0000${kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
      }
    }
  };
  const diff = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames", "-U0"];
  for (const top of tops) {
    const more = await noFilters(top, signal);
    const head = await git(["rev-parse", "--verify", "-q", "HEAD"], top, signal, more);
    // What a commit could take: staged or not, against HEAD (with no commit yet, what is staged, and what isn't), and
    // the files git would add. A push alone sends commits only.
    if (commit) {
      for (const args of head ? [[...diff, "HEAD"]] : [[...diff, "--cached"], diff]) {
        const out = await git(args, top, signal, more);
        if (out) check(top, addedLines(out));
      }
      const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"], top, signal, more);
      if (untracked) check(top, untrackedLines(top, untracked));
    }
    if (push?.length && head) {
      const log = await git(["log", ...push, "--not", "--remotes", `--max-count=${MAX_COMMITS}`, "-p", ...diff.slice(1), "--format=%x00%h"], top, signal, more);
      for (const part of (log ?? "").split("\u0000").slice(1)) {
        const end = part.indexOf("\n");
        if (end > 0) check(top, addedLines(part.slice(end + 1), part.slice(0, end)));
      }
    }
  }
  if (!findings.length) return null;
  return { does: commit && push !== null ? "commit and push" : commit ? "commit" : "push", findings };
}

const where = (f: Finding): string => `${f.file}:${f.line}${f.commit ? ` (commit ${f.commit})` : ""}`;

/** The title of the question ACP asks about such a command. */
export function goingOutTitle(command: string, out: GoingOut): string {
  const named = out.findings.slice(0, 3).map((f) => `${where(f)}, ${f.kind}`);
  const more = out.findings.length > 3 ? `; and ${out.findings.length - 3} more` : "";
  return `Run ${preview(command, 200)} (it would ${out.does} what looks like a credential: ${named.join("; ")}${more})`;
}

/** What the model is told when such a command isn't run: where each credential is, and what to do. */
export function goingOutRefusal(out: GoingOut): string {
  const inCommits = out.findings.some((f) => f.commit);
  return [
    `Not run: this would ${out.does} what looks like a credential:`,
    ...out.findings.map((f) => `- ${where(f)}: ${f.kind}`),
    `A credential pushed to a remote can't be taken back. Take it out of the files${inCommits ? ", and out of the commits not yet pushed that hold it (amend or rewrite them)" : ""}: keep it in a file git ignores, or in an environment variable. If it is a test value, use a placeholder that doesn't look like a real key. Then run the command again.`,
  ].join("\n");
}
