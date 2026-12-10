/**
 * The syntax check after an edit. A Python, JSON, JavaScript or shell file that write, edit or apply_patch changed is
 * parsed, never run, by the language's own parser where it is installed: python3's compile(), JSON.parse,
 * node --check, and bash -n or sh -n. The call's result then says so when it left a file that doesn't parse (with
 * the line), and when a file it said doesn't parse parses again. A file that didn't parse before the call isn't blamed
 * on it: a template, JSX, another dialect.
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { basename, delimiter, extname, join } from "node:path";
import type { ToolContext } from "./types.ts";

/** Larger files aren't checked: generated data and bundles, slow to parse and seldom edited by hand. */
const MAX_CHARS = 1_000_000;
const TIMEOUT_MS = 5_000;
const MESSAGE_CHARS = 200;
const LINE_CHARS = 160;

interface Problem {
  /** The parser, as the result names it: "python3 3.12.1", "JSON", "node --check", "bash -n". */
  checker: string;
  line?: number;
  column?: number;
  message: string;
  /** The line as it is in the file. */
  text?: string;
}

/** null: it parses. undefined: it couldn't be checked (no parser installed, a timeout). */
type Outcome = Problem | null | undefined;

interface Checker {
  /** A file the call created is checked too: not a .js one, which may hold JSX, nor a .json one with comments. */
  newFiles: boolean;
  check(text: string, ctx: ToolContext): Promise<Outcome>;
}

/** Files read as JSON with comments (JSONC) by the tools that own them: never checked. */
const JSONC = /(^|\/)(tsconfig|jsconfig)([.-][^/]*)?\.json$|(^|\/)\.vscode\/[^/]+\.json$|(^|\/)\.?devcontainer\.json$|(^|\/)\.eslintrc\.json$/;

/** What a file's first line names to run it with: "bash" for "#!/usr/bin/env -S bash -e". */
function interpreter(text: string): string | null {
  if (!text.startsWith("#!")) return null;
  const words = text
    .slice(2, text.indexOf("\n") === -1 ? undefined : text.indexOf("\n"))
    .trim()
    .split(/\s+/)
    .map((w) => basename(w));
  if (words[0] === "env") words.shift();
  return words.find((w) => w !== "" && !w.startsWith("-") && !w.includes("=")) ?? null;
}

function checkerFor(display: string, text: string): Checker | null {
  if (text.length > MAX_CHARS) return null;
  const ext = extname(display).toLowerCase();
  if (ext === ".py") return python;
  if (ext === ".json") return JSONC.test(display.replace(/\\/g, "/")) ? null : json;
  if (ext === ".mjs") return javascript("module");
  if (ext === ".cjs") return javascript("commonjs");
  if (ext === ".js") return javascript("either");
  if (ext !== "" && ext !== ".sh" && ext !== ".bash") return null;
  const shell = interpreter(text);
  if (ext === "" && shell !== null && /^python3?(\.\d+)?$/.test(shell)) return python;
  if (shell === "bash") return shellChecker("bash");
  if (shell === "sh" || shell === "dash") return shellChecker("sh");
  return ext !== "" && shell === null ? shellChecker("bash") : null;
}

/** An executable on PATH, as a shell would find it; null when there is none. */
function onPath(name: string): string | null {
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    if (!folder) continue;
    try {
      accessSync(join(folder, name), constants.X_OK);
      return join(folder, name);
    } catch {
      // not here
    }
  }
  return null;
}

/** macOS's /usr/bin/python3 is a stand-in that asks to install the developer tools when they are missing. */
let appleToolsKnown: boolean | null = null;
async function usablePython(ctx: ToolContext): Promise<string | null> {
  const found = onPath("python3");
  if (found === null || process.platform !== "darwin" || found !== "/usr/bin/python3") return found;
  appleToolsKnown ??= (await run("/usr/bin/xcode-select", ["-p"], "", ctx))?.code === 0;
  return appleToolsKnown ? found : null;
}

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a parser on text given on stdin, in a bare environment; null when it couldn't run or didn't finish. */
function run(command: string, args: string[], input: string, ctx: ToolContext): Promise<Ran | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: ctx.root,
        // No NODE_OPTIONS, BASH_ENV or PYTHON* settings: the parser parses and nothing else. C for its messages.
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
        stdio: ["pipe", "pipe", "pipe"],
        signal: ctx.signal,
        timeout: TIMEOUT_MS,
      });
    } catch {
      resolve(null);
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      if (stdout.length < 65_536) stdout += d;
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      if (stderr.length < 65_536) stderr += d;
    });
    child.on("error", () => resolve(null));
    child.on("close", (code, signal) => resolve(signal ? null : { code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const lineOf = (text: string, line: number | undefined): string | undefined => {
  if (!line) return undefined;
  const at = text.split("\n")[line - 1]?.replace(/\r$/, "").trim();
  return at ? at : undefined;
};

const PYTHON_CHECK = `import json, sys
src = sys.stdin.buffer.read()
version = sys.version.split()[0]
try:
    compile(src, sys.argv[1], "exec", dont_inherit=True)
except (SyntaxError, ValueError) as e:
    print(json.dumps({"line": getattr(e, "lineno", None), "column": getattr(e, "offset", None), "message": getattr(e, "msg", None) or str(e), "version": version}))
    sys.exit(1)
print(json.dumps({"version": version}))`;

const python: Checker = {
  newFiles: true,
  async check(text, ctx) {
    const python3 = await usablePython(ctx);
    if (python3 === null) return undefined;
    // -I: nothing from the environment or the working directory; -W ignore: warnings (invalid escapes) aren't errors.
    const r = await run(python3, ["-I", "-W", "ignore", "-c", PYTHON_CHECK, "<edited>"], text, ctx);
    if (r === null || (r.code !== 0 && r.code !== 1)) return undefined;
    let out: { line?: number | null; column?: number | null; message?: string; version?: string };
    try {
      out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
    } catch {
      return undefined;
    }
    if (r.code === 0) return null;
    const line = out.line ?? undefined;
    return {
      checker: `python3 ${out.version ?? ""}`.trim(),
      line,
      column: out.column ?? undefined,
      message: out.message ?? "invalid syntax",
      text: lineOf(text, line),
    };
  },
};

const json: Checker = {
  newFiles: true,
  async check(text) {
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    try {
      JSON.parse(body);
      return null;
    } catch (error) {
      const raw = (error as Error).message;
      const at = /at position (\d+)/.exec(raw);
      let line: number | undefined;
      let column: number | undefined;
      if (at) {
        const upTo = body.slice(0, Number(at[1]));
        line = upTo.split("\n").length;
        column = upTo.length - upTo.lastIndexOf("\n");
      }
      const message = raw.replace(/ at position \d+.*$/s, "").replace(/, ".*" is not valid JSON$/s, "");
      return { checker: "JSON", line, column, message, text: lineOf(body, line) };
    }
  },
};

/** What Node says of ES module syntax read as a script: such a file is a module, and is read again as one. */
const MODULE_ONLY =
  /Cannot use import statement outside a module|Unexpected token 'export'|await is only valid in async functions and the top level bodies of modules|Cannot use 'import\.meta' outside a module/;

async function nodeCheck(text: string, type: "module" | "commonjs", ctx: ToolContext): Promise<Outcome> {
  const r = await run(process.execPath, [`--input-type=${type}`, "--check"], text, ctx);
  if (r === null) return undefined;
  if (r.code === 0) return null;
  const message = /^(\w*Error: .*)$/m.exec(r.stderr)?.[1];
  if (r.code !== 1 || message === undefined) return undefined;
  // "[stdin]:3", the line, and a caret under the column (no caret at the end of the input).
  const at = /^\[stdin\]:(\d+)$/m.exec(r.stderr);
  const caret = /^\[stdin\]:\d+\n.*\n( *)\^/m.exec(r.stderr);
  const line = at ? Number(at[1]) : undefined;
  return { checker: "node --check", line, column: caret ? caret[1]!.length + 1 : undefined, message, text: lineOf(text, line) };
}

/** A .js file is a module or a script by its package.json: read as a script first, and as a module if it is one. */
function javascript(type: "module" | "commonjs" | "either"): Checker {
  return {
    newFiles: type !== "either",
    async check(text, ctx) {
      const first = await nodeCheck(text, type === "module" ? "module" : "commonjs", ctx);
      if (!first || type !== "either" || !MODULE_ONLY.test(first.message)) return first;
      return nodeCheck(text, "module", ctx);
    },
  };
}

function shellChecker(shell: "bash" | "sh"): Checker {
  return {
    newFiles: true,
    async check(text, ctx) {
      const found = onPath(shell);
      if (found === null) return undefined;
      // -n reads the commands and runs none of them; the script comes on stdin.
      const r = await run(found, ["-n"], text, ctx);
      if (r === null) return undefined;
      if (r.code === 0) return null;
      // bash: "bash: line 3: syntax error …"; dash: "sh: 3: Syntax error: …".
      const m = /line (\d+): (.+)/.exec(r.stderr) ?? /^[^:\n]*: (\d+): (.+)$/m.exec(r.stderr);
      if (r.code !== 2 || m === null) return undefined;
      const line = Number(m[1]);
      return { checker: `${shell} -n`, line, message: m[2]!, text: lineOf(text, line) };
    },
  };
}

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function described(p: Problem): string {
  const where = p.line ? `line ${p.line}${p.column ? `, column ${p.column}` : ""}: ` : "";
  const shown = p.text && p.line ? `\n    ${p.line} | ${cut(p.text, LINE_CHARS)}` : "";
  return `${where}${cut(p.message, MESSAGE_CHARS)}${shown}`;
}

export interface SyntaxNote {
  /** The line for the call's result. */
  note: string;
  /** The call left the file not parsing. */
  broken: boolean;
}

/**
 * Checks a file a call has written, `before` being its text before the call (null for a file it created). A note for
 * the call's result, or null when there is nothing to say: the file parses, it can't be checked, or it didn't parse
 * before the call either (and wasn't said not to parse).
 */
export async function syntaxAfterEdit(ctx: ToolContext, display: string, before: string | null, after: string): Promise<SyntaxNote | null> {
  if (ctx.syntaxCheck === false) return null;
  const said = ctx.state.syntaxBroken.has(display);
  const checker = checkerFor(display, after);
  if (checker === null || (before === null && !checker.newFiles && !said)) {
    ctx.state.syntaxBroken.delete(display);
    return null;
  }
  const problem = await checker.check(after, ctx);
  if (problem === undefined) return null;
  if (problem === null) {
    if (!said) return null;
    ctx.state.syntaxBroken.delete(display);
    return { note: `Syntax check: ${display} parses again.`, broken: false };
  }
  // Broken before the call too, or can't tell: not this call's doing (a template, JSX, another dialect).
  if (!said && before !== null && (await checker.check(before, ctx)) !== null) return null;
  ctx.state.syntaxBroken.add(display);
  const how = said ? "still doesn't parse" : before === null ? "doesn't parse" : "no longer parses";
  return { note: `Syntax check: ${display} ${how} (${problem.checker}): ${described(problem)}`, broken: true };
}

/** A file deleted or moved away: nothing more to say about it. True when it had been said not to parse. */
export function forgetSyntax(ctx: ToolContext, display: string): boolean {
  return ctx.state.syntaxBroken.delete(display);
}
