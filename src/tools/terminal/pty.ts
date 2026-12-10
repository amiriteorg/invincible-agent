/**
 * A program running in a real pseudo-terminal, without a native module. The PTY comes from a program that is
 * almost always there:
 *
 * - util-linux `script` (every Debian and Ubuntu image has it: bsdutils is an essential package; RHEL, Arch …);
 * - BSD `script` (macOS, the BSDs), which won't read from a socket (nor, on macOS, a FIFO, which is one), so a `cat`
 *   relays the input through a pipe; when `script` ends, the wrapper reports its exit code and ends the relay;
 * - python3's `pty` module, where neither is.
 *
 * Inside, a small script reports the shell's pid (so the whole session can be stopped), sets the terminal's size
 * with stty, restores the bash tool's environment, then runs the command. Its output feeds a Screen.
 *
 * What the program prints can't choose what gets signalled: the pid report carries a nonce only this session knows,
 * only the first one counts (it is printed before the program runs), and before any signal the pid is checked to
 * still be a descendant of the helper this session spawned. Every kill goes through guardedKill.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardedKill, isDescendant, sessionMembers } from "../../util/kill.ts";
import { cleanTerminalOutput } from "../../util/text.ts";
import { Screen } from "./emulator.ts";

export type Backend = { kind: "util-linux" } | { kind: "bsd" } | { kind: "python"; python: string };

const PY_HELPER = [
  "import os, pty, sys",
  "status = pty.spawn(sys.argv[1:])",
  "code = os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else (status >> 8)",
  "sys.exit(code if code >= 0 else 128 - code)",
].join("\n");

const BSD_WRAPPER = 'cat | { script -q /dev/null "$1" "$2"; code=$?; printf "\\033]7778;%s;%s\\007" "$3" "$code"; kill -KILL 0; }';

const hasCommand = (name: string): boolean => spawnSync("/bin/sh", ["-c", `command -v ${name}`], { stdio: "ignore", timeout: 3000 }).status === 0;

function detect(): Backend | null {
  const forced = process.env.INVINCIBLE_AGENT_PTY;
  if (forced === "none" || process.platform === "win32") return null;
  const python = (): Backend | null => {
    for (const p of ["python3", "python"]) {
      if (spawnSync(p, ["-c", "import pty, os"], { stdio: "ignore", timeout: 5000 }).status === 0) return { kind: "python", python: p };
    }
    return null;
  };
  if (forced === "python") return python();
  const version = spawnSync("script", ["--version"], { encoding: "utf8", timeout: 3000 });
  if (version.status === 0 && /util-linux/.test(`${version.stdout}${version.stderr}`)) return { kind: "util-linux" };
  if (["darwin", "freebsd", "openbsd", "netbsd"].includes(process.platform) && hasCommand("script") && hasCommand("cat")) return { kind: "bsd" };
  return python();
}

let detected: Backend | null | undefined;

/** How this system gives a program a terminal, or null if it can't. */
export function ptyBackend(): Backend | null {
  if (detected === undefined) detected = detect();
  return detected;
}

/** For tests: detect again (after changing INVINCIBLE_AGENT_PTY). */
export function resetPtyBackend(): void {
  detected = undefined;
}

const q = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

export interface PtyStart {
  id: string;
  /** A shell command; empty for an interactive shell. */
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  rows: number;
  cols: number;
  /** bash, or sh. */
  shellPath: string;
  /** Shell code run before the command (restoring the bash tool's environment). */
  prelude: string;
  /** Where the session's script goes. */
  dir: string;
}

export type WaitOutcome = "matched" | "settled" | "exited" | "timeout" | "cancelled";

export class PtySession {
  readonly id: string;
  readonly command: string;
  readonly rows: number;
  readonly cols: number;
  readonly screen: Screen;
  readonly startedAt = Date.now();
  exitCode: number | null = null;
  done = false;
  /** The shell inside the terminal (the session's leader), once it has said its pid (the first, genuine report). */
  innerPid: number | null = null;
  /** Said when the session closes, if something about it is worth saying. */
  closeNote: string | null = null;
  /** Proves a pid or exit-code report comes from this session's own script, not from the program's output. */
  private readonly nonce: string;
  private pidReported = false;
  /** The program's exit code as the BSD wrapper reported it. */
  private reportedExit: number | null = null;
  /** What the PTY helper itself said on stderr (why a session failed to start). */
  helperErrors = "";
  readonly exited: Promise<void>;
  lastOutputAt = 0;
  /** Bumped by every chunk of output. */
  outputSeq = 0;
  /** Lines that scrolled off the screen and haven't been shown yet. */
  private pending: string[] = [];
  /** The output as it came (the last MB of it), for waiting on what a keystroke produced. */
  private stream = "";
  private streamBase = 0;
  private readonly child: ChildProcess;
  private input: { write(data: string): void; close(): void } | null = null;
  private readonly files: string[] = [];
  private readonly decoder = new TextDecoder();

  private constructor(start: PtyStart, child: ChildProcess, files: string[], nonce: string) {
    this.id = start.id;
    this.nonce = nonce;
    this.command = start.command;
    this.rows = start.rows;
    this.cols = start.cols;
    this.child = child;
    this.files = files;
    this.screen = new Screen(start.rows, start.cols);
    this.screen.onReply = (data) => {
      try {
        this.input?.write(data);
      } catch {
        // gone
      }
    };
    this.screen.onOsc = (payload) => {
      const [tag, nonce, value] = payload.split(";");
      if (nonce !== this.nonce || value === undefined || !/^\d+$/.test(value)) return;
      // The pid report: the first one only, printed by our script before the program starts.
      if (tag === "7777" && !this.pidReported) {
        this.pidReported = true;
        this.innerPid = Number(value);
      }
      // The BSD wrapper's exit code, printed after the program ended.
      if (tag === "7778") this.reportedExit = Number(value);
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      const text = this.decoder.decode(chunk, { stream: true });
      this.stream += text;
      if (this.stream.length > 2_000_000) {
        const drop = this.stream.length - 1_000_000;
        this.stream = this.stream.slice(drop);
        this.streamBase += drop;
      }
      this.screen.write(text);
      this.pending.push(...this.screen.takeScrolled());
      if (this.pending.length > 5000) this.pending.splice(0, this.pending.length - 5000);
      this.lastOutputAt = Date.now();
      this.outputSeq++;
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (this.helperErrors.length < 4000) this.helperErrors += chunk.toString("utf8");
    });
    this.exited = new Promise((resolve) => {
      child.once("error", (error) => {
        this.helperErrors += `${error.message}\n`;
        this.finish(127);
        resolve();
      });
      child.once("exit", (code, signal) => {
        // The BSD wrapper ends itself with SIGKILL after reporting the program's exit code.
        this.finish(this.reportedExit ?? code ?? (signal ? 128 + (signalNumber(signal) ?? 0) : 1));
        resolve();
      });
    });
  }

  private finish(code: number): void {
    if (this.done) return;
    this.done = true;
    this.exitCode = code;
    try {
      this.input?.close();
    } catch {
      // closed
    }
  }

  static async start(start: PtyStart, backend: Backend): Promise<PtySession> {
    const script = join(start.dir, `${start.id}.sh`);
    const nonce = randomBytes(12).toString("hex");
    const lines = [
      // The session's leader says its pid, so that closing can stop everything in it.
      `printf '\\033]7777;${nonce};%s\\007' "$$"`,
      `stty rows ${start.rows} cols ${start.cols} 2>/dev/null`,
      start.prelude,
      start.command.trim() ? `exec ${q(start.shellPath)} -c ${q(start.command)}` : `exec ${q(start.shellPath)}${/bash$/.test(start.shellPath) ? " -i" : ""}`,
      "",
    ];
    writeFileSync(script, lines.join("\n"));
    const env = { ...start.env, SHELL: start.shellPath };
    const files = [script];
    let child: ChildProcess;
    if (backend.kind === "util-linux") {
      child = spawn("script", ["-qfec", `${q(start.shellPath)} ${q(script)}`, "/dev/null"], {
        cwd: start.cwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else if (backend.kind === "python") {
      child = spawn(backend.python, ["-c", PY_HELPER, start.shellPath, script], { cwd: start.cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } else {
      // cat turns our socket into the pipe BSD script needs. When script ends, its exit code goes out as a private
      // OSC sequence and the wrapper's process group (cat with it) ends, so the session ends when the program does.
      child = spawn("/bin/sh", ["-c", BSD_WRAPPER, "sh", start.shellPath, script, nonce], {
        cwd: start.cwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    }
    const session = new PtySession(start, child, files, nonce);
    const stdin = child.stdin!;
    stdin.on("error", () => {});
    session.input = { write: (data) => stdin.write(data), close: () => stdin.end() };
    return session;
  }

  /** Writes keystrokes to the program. */
  write(data: string): void {
    if (this.done) throw new Error(`${this.id} has exited`);
    if (!this.input) throw new Error(`${this.id} has no input`);
    this.input.write(data);
  }

  /** The lines that scrolled off since they were last taken. */
  takeScrolled(): string[] {
    const out = this.pending;
    this.pending = [];
    return out;
  }

  /** What a pattern is matched against: what scrolled past (not yet shown), then the screen. */
  visibleText(): string {
    return this.pending.length ? `${this.pending.join("\n")}\n${this.screen.text()}` : this.screen.text();
  }

  /** Where the output stands now: what came after it can be had with outputSince. */
  outputMark(): number {
    return this.streamBase + this.stream.length;
  }

  /** The output since a mark, as text (escape sequences and redrawn lines cleaned away; at most its last 50,000 characters). */
  outputSince(mark: number): string {
    const raw = this.stream.slice(Math.max(0, mark - this.streamBase));
    return cleanTerminalOutput(raw.length > 50_000 ? raw.slice(-50_000) : raw);
  }

  /**
   * Waits for: `match` to hold (when given), shown the screen and the output since `since`; otherwise the output to
   * settle (no new output for `settleMs`, or none at all for a while); the program to exit; or `maxMs`.
   */
  async waitFor(options: {
    maxMs: number;
    settleMs: number;
    match?: (view: { screen: string; output: string }) => boolean;
    since?: number;
    signal?: AbortSignal;
    /** Don't settle on a blank screen: wait for the program to show something (a slow start: ssh, a VM, imports). */
    untilVisible?: boolean;
  }): Promise<WaitOutcome> {
    const start = Date.now();
    const seqAtStart = this.outputSeq;
    const since = options.since ?? this.outputMark();
    for (;;) {
      if (options.match && options.match({ screen: this.visibleText(), output: this.outputSince(since) })) return "matched";
      if (this.done) return "exited";
      if (options.signal?.aborted) return "cancelled";
      const now = Date.now();
      if (now - start >= options.maxMs) return "timeout";
      if (!options.match) {
        const quietFor = now - Math.max(this.lastOutputAt, start);
        const sawOutput = this.outputSeq > seqAtStart;
        if (options.untilVisible && !this.screen.text()) {
          // nothing on the screen yet: keep waiting (up to maxMs)
        } else if (sawOutput ? quietFor >= options.settleMs : now - start >= Math.max(options.settleMs * 2, 1000)) return "settled";
      }
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  /** Stops the program and everything in its terminal. */
  async close(): Promise<void> {
    if (!this.done) {
      const helper = this.child.pid;
      /** The inner session's leader, if it still is one of ours: a descendant of the helper we spawned. */
      const inner = (): number | null => {
        if (this.innerPid === null) return null;
        if (isDescendant(this.innerPid, helper)) return this.innerPid;
        this.closeNote ??= `the process inside ${this.id} could no longer be confirmed as this terminal's, so only the terminal's helper was stopped`;
        return null;
      };
      // The helper was spawned detached: its pid is its own process group's.
      const kill = (pid: number | null | undefined, signal: NodeJS.Signals): void => {
        if (!pid) return;
        guardedKill(-pid, signal);
        guardedKill(pid, signal);
      };
      // Everything started in the terminal, background jobs in their own process groups included (a shell passes
      // a hangup on to its jobs only sometimes), listed from the verified leader while it is there.
      const leader = inner();
      const members = leader ? sessionMembers(leader) : null;
      if (leader && !members) {
        this.closeNote ??= `${this.id}'s processes couldn't be confirmed as a session of their own, so only its program and the terminal's helper were stopped`;
      }
      let listed: number[] = [];
      const signalAll = (signal: NodeJS.Signals): void => {
        // Listed before the leader is signalled, while every member still has the terminal (outside Linux they are
        // found by it, and lose it when the leader exits, so only that first listing finds them), and listed again
        // each time: one that ended, its pid perhaps another's now, is no longer among them.
        listed = members?.() ?? [];
        // The leader, while the helper is there: once it has exited, so has the leader.
        if (leader !== null && !this.done) kill(inner(), signal);
        for (const pid of listed) guardedKill(pid, signal);
      };
      /** Whether, within `ms`, the helper has exited and every member listed last is gone. */
      const stoppedWithin = async (ms: number): Promise<boolean> => {
        const until = Date.now() + ms;
        for (;;) {
          if (this.done && listed.every((pid) => !guardedKill(pid, 0))) return true;
          if (Date.now() >= until) return false;
          await new Promise((r) => setTimeout(r, 25));
        }
      };
      // A hangup first, as when a terminal window closes; only then does the input close (a shell that read
      // end-of-file first would exit without hanging up its jobs).
      signalAll("SIGHUP");
      try {
        this.input?.close();
      } catch {
        // closed
      }
      // Then whatever outlived the hangup (the helper, a job that ignores it) is terminated, and at last killed. The
      // helper's group only while the helper is there: once it has exited, its pid may be another's.
      if (!(await stoppedWithin(300))) {
        signalAll("SIGTERM");
        if (!this.done) kill(helper, "SIGTERM");
        if (!(await stoppedWithin(700))) {
          signalAll("SIGKILL");
          if (!this.done) kill(helper, "SIGKILL");
          await stoppedWithin(1000);
        }
      }
    }
    for (const file of this.files) rmSync(file, { force: true });
  }
}

const SIGNALS: Partial<Record<NodeJS.Signals, number>> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15, SIGPIPE: 13, SIGABRT: 6 };
const signalNumber = (signal: NodeJS.Signals): number | undefined => SIGNALS[signal];
