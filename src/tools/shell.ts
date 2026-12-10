/**
 * The session's shell. Its state persists from one command to the next as one shell's would: the working directory,
 * variables (exported or not), functions and aliases. Each command still runs as its own process group, with its
 * output going to a file rather than a pipe, which buys three things a single long-lived shell process can't give:
 *
 * - a timeout kills the command and everything it started (the whole process group), and the shell's state survives;
 * - a server or watcher started with `&` keeps running after the command returns, and can't block it or die of a
 *   closed pipe (SIGPIPE) when nobody reads its output;
 * - nothing a command does can read the agent's own input or write to its stdout (the ACP channel).
 *
 * How: each command is a script that first sources the state file, then runs the command; an EXIT trap writes the
 * state back (`declare -p`, `declare -f`, `alias -p`, `cd`). Without bash, POSIX sh keeps the directory and the
 * exported variables. Stdin is /dev/null, and the environment says there's no terminal and no one to ask.
 *
 * `run_in_background` jobs run the same way, detached, their output to a log read with `bash_output`.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanTerminalOutput, collapseRepeatedLines, formatInt, truncateMiddle } from "../util/text.ts";
import { guardedKill } from "../util/kill.ts";
import { TerminalManager } from "./terminal/manager.ts";

export interface ShellOptions {
  /** The working directory the shell starts in. */
  cwd: string;
  /** Environment variables to leave out (the API key's, say). */
  hideEnv?: readonly string[];
  /** Values to keep out of the environment whatever their names (the API key itself). */
  hideValues?: readonly string[];
  /** Variables passed through whatever the rules above say (--pass-env). */
  passEnv?: readonly string[];
  /** Characters of output kept for the model (head and tail). */
  maxOutputChars?: number;
  /** Bytes of whole outputs kept on disk at most (outputs too long to show): the oldest go first. */
  maxKeptBytes?: number;
  /** The shell to use; found on PATH when not given (bash, else sh). */
  shell?: string;
}

/** Bytes of whole outputs a session keeps on disk at most, by default. */
const MAX_KEPT_BYTES = 256 * 1024 * 1024;

/** Bytes of output a command may write before it is stopped. */
export const MAX_COMMAND_OUTPUT = 200 * 1024 * 1024;
/** Bytes a background job's log may reach before it is emptied (the job keeps running). */
const MAX_JOB_LOG = 64 * 1024 * 1024;

export interface CommandResult {
  output: string;
  /** It wrote more than MAX_COMMAND_OUTPUT and was stopped. */
  flooded: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  cancelled: boolean;
  /** Bytes the command wrote in all (before truncation). */
  bytes: number;
  truncated: boolean;
  /** Processes it started are still running (a server started with `&`), writing to `logPath`. */
  leftRunning: boolean;
  logPath: string | null;
  /** It was still running when the wait (`detachAfterMs`) was over: it goes on as this background job. */
  movedTo?: string;
  /** The shell's directory after the command. */
  cwd: string;
  durationMs: number;
}

export interface BackgroundJob {
  id: string;
  pid: number;
  command: string;
  logPath: string;
  startedAt: number;
  exitCode: number | null;
  signal: string | null;
  done: boolean;
  /** When it ended. */
  endedAt?: number;
  /** The model has been told it ended (bash_output, bash_kill, its start, or the session's note). */
  endShown?: boolean;
  /** Bytes of the log already shown. */
  shown: number;
  /** The log passed its limit and was emptied since it was last read. */
  logEmptied?: boolean;
  /** The work-state counter when it started (to tell whether it ran after a change). */
  seq?: number;
  /**
   * A command run in the foreground, moved here because it outlasted the wait. Its timeout still applies, and it is
   * stopped when the session ends, as a foreground command would be, even when background jobs are kept.
   */
  moved?: boolean;
  /** Its timeout ran out and it was killed (a moved command). */
  timedOut?: boolean;
  child: ChildProcess;
  exited: Promise<void>;
}

const NONINTERACTIVE_ENV: Record<string, string> = {
  CI: "1",
  PAGER: "cat",
  GIT_PAGER: "cat",
  MANPAGER: "cat",
  SYSTEMD_PAGER: "",
  DEBIAN_FRONTEND: "noninteractive",
  GIT_TERMINAL_PROMPT: "0",
  GIT_EDITOR: "true",
  EDITOR: "true",
  VISUAL: "true",
  PIP_NO_INPUT: "1",
  PIP_DISABLE_PIP_VERSION_CHECK: "1",
  PYTHONUNBUFFERED: "1",
  NPM_CONFIG_YES: "true",
  HOMEBREW_NO_AUTO_UPDATE: "1",
  TERM: "dumb",
  NO_COLOR: "1",
};

/** What the bash tool sets to keep commands from asking anything; a terminal gets the environment's own values back. */
const INTERACTIVE_AGAIN = [
  "CI",
  "NPM_CONFIG_YES",
  "GIT_TERMINAL_PROMPT",
  "GIT_EDITOR",
  "EDITOR",
  "VISUAL",
  "PIP_NO_INPUT",
  "DEBIAN_FRONTEND",
  "TERM",
  "NO_COLOR",
];

/** A terminal's environment over the base one: a real terminal type, pagers that don't page. */
const TERMINAL_ENV: Record<string, string> = Object.fromEntries([
  ...Object.entries(NONINTERACTIVE_ENV).filter(([key]) => !INTERACTIVE_AGAIN.includes(key)),
  ["TERM", "xterm-256color"],
]);

/** Variables the shell's state never carries (they belong to each shell, or would break the next one). */
const SPECIAL_VARS =
  "__inv_*|BASH|BASH_*|BASHOPTS|BASHPID|COLUMNS|COMP_*|DIRSTACK|EPOCHREALTIME|EPOCHSECONDS|EUID|FUNCNAME|GROUPS|HISTCMD|HOSTNAME|HOSTTYPE|IFS|LINENO|LINES|MACHTYPE|OLDPWD|OPTARG|OPTERR|OPTIND|OSTYPE|PIPESTATUS|PPID|PS1|PS2|PS3|PS4|PWD|RANDOM|SECONDS|SHELL|SHELLOPTS|SHLVL|SRANDOM|UID|_";

const q = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

function findShell(): { path: string; bash: boolean } {
  for (const candidate of ["bash", "/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash"]) {
    const probe = spawnSync(candidate, ["-c", "echo $BASH_VERSION"], { encoding: "utf8", timeout: 5000 });
    if (probe.status === 0 && probe.stdout.trim()) return { path: candidate, bash: true };
  }
  return { path: "/bin/sh", bash: false };
}

let detected: { path: string; bash: boolean } | null = null;

export class ShellSession {
  readonly dir: string;
  /**
   * Where the output of commands and jobs is written, and the whole of an output too long to show is kept: the file
   * tools read it without asking (it is the model's own output). Its real path, inside `dir`.
   */
  readonly outputsDir: string;
  private readonly statePath: string;
  private readonly shellPath: string;
  private readonly bash: boolean;
  private readonly env: NodeJS.ProcessEnv;
  /** The environment before the bash tool's non-interactive settings (what a terminal starts from). */
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly maxOutputChars: number;
  private cwdNow: string;
  private readonly root: string;
  private counter = 0;
  private readonly maxKeptBytes: number;
  /** The whole outputs kept, oldest first, and their bytes. */
  private readonly kept: { path: string; bytes: number }[] = [];
  private keptBytes = 0;
  private running: { child: ChildProcess; kill: () => void } | null = null;
  private readonly jobs = new Map<string, BackgroundJob>();
  private disposed = false;

  constructor(options: ShellOptions) {
    this.root = options.cwd;
    this.cwdNow = options.cwd;
    this.maxOutputChars = options.maxOutputChars ?? 16_000;
    this.maxKeptBytes = options.maxKeptBytes ?? MAX_KEPT_BYTES;
    if (options.shell) {
      this.shellPath = options.shell;
      this.bash = /bash/.test(options.shell);
    } else {
      detected ??= findShell();
      this.shellPath = detected.path;
      this.bash = detected.bash;
    }
    this.dir = mkdtempSync(join(tmpdir(), "invincible-agent-"));
    this.outputsDir = join(realpathSync(this.dir), "outputs");
    mkdirSync(this.outputsDir);
    this.statePath = join(this.dir, "state.sh");
    const hidden = new Set(options.hideEnv ?? []);
    const hiddenValues = new Set((options.hideValues ?? []).filter((v) => v.length >= 8));
    const passed = new Set(options.passEnv ?? []);
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (!passed.has(key) && (hidden.has(key) || key.startsWith("INVINCIBLE_AGENT_") || hiddenValues.has(value))) continue;
      env[key] = value;
    }
    delete env.FORCE_COLOR;
    delete env.CLICOLOR_FORCE;
    this.baseEnv = env;
    this.env = { ...env, ...NONINTERACTIVE_ENV };
  }

  private terminalManager: TerminalManager | null = null;

  /** The session's interactive terminals (terminal_start, terminal_send, terminal_close). */
  get terminals(): TerminalManager {
    this.terminalManager ??= new TerminalManager({
      dir: this.dir,
      cwd: () => this.startDir(),
      env: () => ({ ...this.baseEnv, ...TERMINAL_ENV }),
      shellPath: this.shellPath,
      prelude: () => this.terminalPrelude(),
    });
    return this.terminalManager;
  }

  /**
   * Inside a terminal: the bash tool's state (its directory and variables), then, for what the bash tool sets to keep
   * commands from asking anything (CI, EDITOR, GIT_TERMINAL_PROMPT …), the environment's own values: a terminal is
   * there to be interactive. Pagers stay cat, so a stray `git log` doesn't trap the session in less.
   */
  private terminalPrelude(): string {
    const lines = [`if [ -f ${q(this.statePath)} ]; then . ${q(this.statePath)} >/dev/null 2>&1; fi`];
    for (const key of INTERACTIVE_AGAIN) {
      const original = this.baseEnv[key];
      lines.push(original === undefined ? `unset ${key}` : `export ${key}=${q(original)}`);
    }
    lines.push("export TERM=xterm-256color");
    return lines.join("\n");
  }

  get cwd(): string {
    return this.cwdNow;
  }

  get shellName(): string {
    return this.bash ? "bash" : "sh";
  }

  /**
   * The script a command runs as. With `detachedMark`, the state is saved only while that file doesn't exist: a command
   * moved to the background must not overwrite, when it ends, the state of the commands run since.
   */
  private script(command: string, saveState: boolean, detachedMark?: string): string {
    const restore = `if [ -f ${q(this.statePath)} ]; then . ${q(this.statePath)} >/dev/null 2>&1; fi`;
    const lines = [restore];
    const skipIfDetached = detachedMark ? [`  if [ -e ${q(detachedMark)} ]; then exit $__inv_status; fi`] : [];
    if (this.bash) {
      lines.push("shopt -s expand_aliases 2>/dev/null");
      if (saveState) {
        lines.push(
          "__inv_save() {",
          "  __inv_status=$?",
          ...skipIfDetached,
          "  {",
          "    if type compgen >/dev/null 2>&1; then",
          "      IFS=$' \\t\\n'",
          "      for __inv_n in $(compgen -v); do",
          `        case "$__inv_n" in ${SPECIAL_VARS}) continue ;; esac`,
          '        declare -p "$__inv_n" 2>/dev/null',
          "      done",
          "    else",
          "      export -p",
          "    fi",
          "    declare -f",
          "    alias -p",
          "    printf 'cd -- %q 2>/dev/null\\n' \"$PWD\"",
          `  } > ${q(`${this.statePath}.new`)} 2>/dev/null && mv -f ${q(`${this.statePath}.new`)} ${q(this.statePath)}`,
          "  exit $__inv_status",
          "}",
          "trap __inv_save EXIT",
        );
      }
    } else if (saveState) {
      lines.push(
        "__inv_save() {",
        "  __inv_status=$?",
        ...skipIfDetached,
        `  { export -p; printf "cd -- '%s' 2>/dev/null\\n" "$(printf %s "$PWD" | sed "s/'/'\\\\\\\\''/g")"; } > ${q(`${this.statePath}.new`)} 2>/dev/null && mv -f ${q(`${this.statePath}.new`)} ${q(this.statePath)}`,
        "  exit $__inv_status",
        "}",
        "trap __inv_save EXIT",
      );
    }
    // The command on lines of its own, so nothing after it depends on how it ends (an unclosed here-document).
    lines.push(command, "");
    return lines.join("\n");
  }

  /** The working directory after a command: the state file's last `cd`. */
  private readCwd(): string {
    try {
      const text = statSync(this.statePath).size < 4_000_000 ? readTail(this.statePath, 8192) : "";
      const lines = text.trimEnd().split("\n");
      const last = lines[lines.length - 1] ?? "";
      const m = /^cd -- (.*) 2>\/dev\/null$/.exec(last);
      if (m) {
        const dir = unquoteShell(m[1]!);
        if (dir && existsSync(dir)) return dir;
      }
    } catch {
      // no state yet
    }
    return this.cwdNow;
  }

  /** The directory a command starts in: the last one, or the root again if that one is gone. */
  private startDir(): string {
    if (existsSync(this.cwdNow)) return this.cwdNow;
    this.cwdNow = this.root;
    return this.root;
  }

  /**
   * Runs a command and waits for it, up to its timeout. With `detachAfterMs`, a command still running when that wait is
   * over goes on as a background job (`movedTo`), and its timeout still applies.
   */
  async run(command: string, options: { timeoutMs: number; signal?: AbortSignal; detachAfterMs?: number }): Promise<CommandResult> {
    if (this.disposed) throw new Error("the shell was closed");
    const n = ++this.counter;
    const scriptPath = join(this.dir, `cmd-${n}.sh`);
    const logPath = join(this.outputsDir, `command-${n}.log`);
    const detachedMark = options.detachAfterMs !== undefined ? join(this.dir, `cmd-${n}.detached`) : undefined;
    writeFileSync(scriptPath, this.script(command, true, detachedMark));
    // Append mode, as for a job: if the command goes on in the background, its log may be emptied under it.
    const fd = openSync(logPath, "a");
    const started = Date.now();
    let child: ChildProcess;
    try {
      child = spawn(this.shellPath, [scriptPath], { cwd: this.startDir(), env: this.env, detached: true, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
    let timedOut = false;
    let cancelled = false;
    const pid = child.pid;
    const killGroup = (sig: NodeJS.Signals): void => {
      if (pid !== undefined) guardedKill(-pid, sig);
    };
    const groupAlive = (): boolean => pid !== undefined && guardedKill(-pid, 0);
    let moved: BackgroundJob | undefined;
    let hardKill: NodeJS.Timeout | undefined;
    const stop = (): void => {
      killGroup("SIGTERM");
      hardKill ??= setTimeout(() => killGroup("SIGKILL"), 2000);
      if (moved) hardKill.unref();
    };
    this.running = { child, kill: stop };
    const timer = setTimeout(
      () => {
        timedOut = true;
        if (moved) moved.timedOut = true;
        stop();
      },
      Math.max(1, options.timeoutMs),
    );
    // A command that floods its output (cat /dev/urandom, a runaway loop) is stopped before it fills the disk.
    let flooded = false;
    const watchdog = setInterval(() => {
      try {
        if (statSync(logPath).size > MAX_COMMAND_OUTPUT) {
          flooded = true;
          stop();
        }
      } catch {
        // the log is gone
      }
    }, 1000);
    const onAbort = (): void => {
      cancelled = true;
      stop();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    const exited = new Promise<{ code: number | null; signal: string | null; error?: Error }>((resolve) => {
      child.once("error", (err) => resolve({ code: 127, signal: null, error: err }));
      child.once("exit", (exitCode, sig) => resolve({ code: exitCode, signal: sig }));
    });
    let waitTimer: NodeJS.Timeout | undefined;
    const first =
      options.detachAfterMs === undefined
        ? await exited
        : await Promise.race([
            exited,
            new Promise<"wait over">((resolve) => (waitTimer = setTimeout(() => resolve("wait over"), Math.max(1, options.detachAfterMs!)))),
          ]);
    clearTimeout(waitTimer);

    if (first === "wait over" && !timedOut && !cancelled && !flooded) {
      // It outlasted the wait: it goes on as a job, so one command can't hold up the run. It no longer saves the
      // shell's state when it ends; the job watcher keeps its log in bounds; its timeout still kills it.
      writeFileSync(detachedMark!, "");
      clearInterval(watchdog);
      options.signal?.removeEventListener("abort", onAbort);
      timer.unref();
      child.unref();
      this.running = null;
      const job: BackgroundJob = {
        id: `bg${this.jobs.size + 1}`,
        pid: pid ?? -1,
        command,
        logPath,
        startedAt: started,
        exitCode: null,
        signal: null,
        done: false,
        shown: 0,
        moved: true,
        child,
        exited: Promise.resolve(),
      };
      moved = job;
      job.exited = exited.then(({ code, signal }) => {
        clearTimeout(timer);
        if (hardKill && !groupAlive()) clearTimeout(hardKill);
        job.done = true;
        job.endedAt = Date.now();
        job.exitCode = code;
        job.signal = signal;
      });
      this.jobs.set(job.id, job);
      this.watchJobs();
      const read = readOutput(logPath, this.maxOutputChars, 0, logPath);
      job.shown = read.bytes;
      return {
        output: read.text,
        flooded: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled: false,
        bytes: read.bytes,
        truncated: read.truncated,
        leftRunning: false,
        logPath,
        cwd: this.cwdNow,
        durationMs: Date.now() - started,
        movedTo: job.id,
      };
    }

    const { code, signal, error } = first === "wait over" ? await exited : first;
    clearTimeout(timer);
    clearInterval(watchdog);
    options.signal?.removeEventListener("abort", onAbort);
    this.running = null;
    // Something it started still runs (a server put in the background with &): leave it be, but say so. A command
    // that was killed keeps its SIGKILL timer while anything of its group is left.
    const leftRunning = !timedOut && !cancelled && !flooded && groupAlive();
    if (hardKill && !groupAlive()) clearTimeout(hardKill);
    // Cut to its head and tail, its output is kept whole and named; shown whole, its log goes.
    const read = readOutput(logPath, this.maxOutputChars, 0, leftRunning ? undefined : logPath);
    rmSync(scriptPath, { force: true });
    if (!leftRunning && !read.truncated) rmSync(logPath, { force: true });
    else if (!leftRunning) this.keep(logPath);
    if (!timedOut && !cancelled && !flooded) this.cwdNow = this.readCwd();
    return {
      output: error ? `The shell could not start: ${error.message}${read.text ? `\n${read.text}` : ""}` : read.text,
      flooded,
      exitCode: code,
      signal,
      timedOut,
      cancelled,
      bytes: read.bytes,
      truncated: read.truncated,
      leftRunning,
      logPath: leftRunning ? logPath : null,
      cwd: this.cwdNow,
      durationMs: Date.now() - started,
    };
  }

  startBackground(command: string): BackgroundJob {
    if (this.disposed) throw new Error("the shell was closed");
    const n = ++this.counter;
    const id = `bg${this.jobs.size + 1}`;
    const scriptPath = join(this.dir, `bg-${n}.sh`);
    const logPath = join(this.outputsDir, `${id}.log`);
    writeFileSync(scriptPath, this.script(command, false));
    // Append mode, so the log can be emptied under a job that keeps writing.
    const fd = openSync(logPath, "a");
    let child: ChildProcess;
    try {
      child = spawn(this.shellPath, [scriptPath], { cwd: this.startDir(), env: this.env, detached: true, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
    child.unref();
    const job: BackgroundJob = {
      id,
      pid: child.pid ?? -1,
      command,
      logPath,
      startedAt: Date.now(),
      exitCode: null,
      signal: null,
      done: false,
      shown: 0,
      child,
      exited: Promise.resolve(),
    };
    job.exited = new Promise<void>((resolve) => {
      child.once("error", (err) => {
        job.done = true;
        job.endedAt = Date.now();
        job.exitCode = 127;
        try {
          writeFileSync(logPath, `The shell could not start: ${err.message}\n`, { flag: "a" });
        } catch {
          // the log is gone
        }
        resolve();
      });
      child.once("exit", (code, sig) => {
        job.done = true;
        job.endedAt = Date.now();
        job.exitCode = code;
        job.signal = sig;
        resolve();
      });
    });
    this.jobs.set(id, job);
    this.watchJobs();
    return job;
  }

  private jobWatch: NodeJS.Timeout | null = null;

  /** Empties the log of a background job that has written too much (a chatty server), so it can't fill the disk. */
  private watchJobs(): void {
    if (this.jobWatch) return;
    this.jobWatch = setInterval(() => {
      for (const job of this.jobs.values()) {
        if (job.done) continue;
        try {
          if (statSync(job.logPath).size > MAX_JOB_LOG) {
            truncateSync(job.logPath, 0);
            job.shown = 0;
            job.logEmptied = true;
          }
        } catch {
          // gone
        }
      }
    }, 5000);
    this.jobWatch.unref();
  }

  job(id: string): BackgroundJob | undefined {
    return this.jobs.get(id.trim());
  }

  get jobList(): BackgroundJob[] {
    return [...this.jobs.values()];
  }

  /** Keeps a text whole in the outputs folder (a tool's output too long to show the model) and returns its path. */
  keepOutput(text: string): string {
    const path = join(this.outputsDir, `output-${++this.counter}.txt`);
    writeFileSync(path, text);
    this.keep(path);
    return path;
  }

  /** Counts a whole output kept on disk, and removes the oldest while they hold more than maxKeptBytes (never the last). */
  private keep(path: string): void {
    let bytes: number;
    try {
      bytes = statSync(path).size;
    } catch {
      return;
    }
    this.kept.push({ path, bytes });
    this.keptBytes += bytes;
    while (this.keptBytes > this.maxKeptBytes && this.kept.length > 1) {
      const oldest = this.kept.shift()!;
      rmSync(oldest.path, { force: true });
      this.keptBytes -= oldest.bytes;
    }
  }

  /** A job's last lines of output, cleaned, without counting them as shown. */
  tailOf(job: BackgroundJob, lines: number): string {
    const read = readOutput(job.logPath, 2000, job.shown);
    return read.text.trimEnd().split("\n").slice(-lines).join("\n");
  }

  /** New output of a background job since it was last read, waiting up to `waitMs` for it to finish. */
  async readJob(job: BackgroundJob, waitMs: number, signal?: AbortSignal): Promise<{ output: string; bytes: number; truncated: boolean }> {
    if (!job.done && waitMs > 0) {
      await Promise.race([
        job.exited,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, waitMs);
          signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        }),
      ]);
    }
    const read = readOutput(job.logPath, this.maxOutputChars, job.shown, job.logPath);
    job.shown += read.bytes;
    const emptied = job.logEmptied ? `[the job's log passed ${MAX_JOB_LOG / 1024 / 1024} MB and was emptied; older output is gone]\n` : "";
    job.logEmptied = false;
    return { output: emptied + read.text, bytes: read.bytes, truncated: read.truncated };
  }

  async killJob(job: BackgroundJob): Promise<void> {
    if (job.done) return;
    guardedKill(-job.pid, "SIGTERM");
    const quit = await Promise.race([job.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]);
    if (!quit) {
      guardedKill(-job.pid, "SIGKILL");
      await Promise.race([job.exited, new Promise((r) => setTimeout(r, 1000))]);
    }
  }

  /**
   * Ends the session: a running command is killed, and so is one moved to the background; jobs started there are
   * killed too unless `keepBackground` (a headless run leaves a server it was asked to start running).
   */
  async dispose(options: { keepBackground?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.jobWatch) clearInterval(this.jobWatch);
    this.running?.kill();
    if (this.terminalManager) await this.terminalManager.closeAll();
    // A command moved to the background is stopped like one in the foreground; jobs started there may be kept.
    await Promise.all([...this.jobs.values()].filter((job) => !options.keepBackground || job.moved).map((job) => this.killJob(job)));
    const anyLeft = options.keepBackground && [...this.jobs.values()].some((job) => !job.done);
    // Logs of jobs still running stay where they are being written.
    if (!anyLeft) rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Reads the last `bytes` of a file. */
function readTail(path: string, bytes: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** `%q`-quoted (bash) or single-quoted (sh) text, unquoted. */
function unquoteShell(s: string): string {
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replaceAll("'\\''", "'");
  if (s.startsWith("$'")) {
    return s.slice(2, -1).replace(/\\(.)/g, (_, c: string) => ({ n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'" })[c] ?? c);
  }
  return s.replace(/\\(.)/g, "$1");
}

/**
 * A file's output from byte `from` on, for the model: cleaned of terminal codes, repeated lines collapsed, and cut
 * to its head and tail if long. Of a large file only the head and the tail are read from disk.
 */
export function readOutput(path: string, maxChars: number, from = 0, keptAt?: string): { text: string; bytes: number; truncated: boolean } {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return { text: "", bytes: 0, truncated: false };
  }
  try {
    const size = fstatSync(fd).size;
    const total = Math.max(0, size - from);
    const window = maxChars * 4;
    const clean = (buf: Buffer): string => collapseRepeatedLines(cleanTerminalOutput(buf.toString("utf8")));
    if (total <= window * 2) {
      const buf = Buffer.alloc(total);
      readSync(fd, buf, 0, total, from);
      const kept = truncateMiddle(clean(buf), maxChars, keptAt);
      return { text: kept.text, bytes: total, truncated: kept.truncated };
    }
    const headBuf = Buffer.alloc(window);
    const tailBuf = Buffer.alloc(window);
    readSync(fd, headBuf, 0, window, from);
    readSync(fd, tailBuf, 0, window, size - window);
    const half = Math.floor(maxChars / 2);
    let head = clean(headBuf).slice(0, half);
    const headBreak = head.lastIndexOf("\n");
    if (headBreak > half * 0.8) head = head.slice(0, headBreak + 1);
    let tail = clean(tailBuf).slice(-half);
    const tailBreak = tail.indexOf("\n");
    if (tailBreak !== -1 && tailBreak < half * 0.2) tail = tail.slice(tailBreak + 1);
    const omitted = total - Buffer.byteLength(head) - Buffer.byteLength(tail);
    const note = keptAt
      ? `[... about ${formatInt(omitted)} bytes not shown here. The whole output, ${formatInt(total)} bytes as the command wrote it, is in ${keptAt}: read it with read (offset and limit) or search it with grep.]`
      : `[... about ${formatInt(omitted)} bytes omitted from the middle; the output was ${formatInt(total)} bytes in total ...]`;
    return { text: `${head}${head.endsWith("\n") ? "" : "\n"}${note}\n${tail}`, bytes: total, truncated: true };
  } finally {
    closeSync(fd);
  }
}
