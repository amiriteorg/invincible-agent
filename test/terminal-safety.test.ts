/**
 * What a terminal shows must never decide what gets signalled. Written so that a regression can't take down the
 * machine running it: the only real process a test lets the terminal name is a sacrificial sleep of its own, and the
 * kill guard is checked against a stub, never with real signals to -1, 0, 1 or our own processes.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { ptyBackend } from "../src/tools/terminal/pty.ts";
import { guardedKill, ownProcessGroup, sessionMembers, type ProcessProbe } from "../src/util/kill.ts";
import { newWorkState, type ToolContext } from "../src/tools/types.ts";
import { tempDir } from "./helpers/run.ts";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the kill guard", () => {
  it("never passes -1, 0, 1, a negative of those, or our own pid, parent or group to kill", () => {
    const reached: number[] = [];
    const stub = (pid: number): boolean => {
      reached.push(pid);
      return true;
    };
    const group = ownProcessGroup();
    const refused = [-1, 0, 1, -0, Number.NaN, 1.5, process.pid, -process.pid, process.ppid, -process.ppid, ...(group ? [group, -group] : [])];
    for (const target of refused) assert.equal(guardedKill(target, "SIGTERM", stub), false, String(target));
    assert.deepEqual(reached, [], "none of them reached kill");
    assert.equal(guardedKill(424242, "SIGTERM", stub), true);
    assert.equal(guardedKill(-424242, "SIGKILL", stub), true);
    assert.deepEqual(reached, [424242, -424242]);
  });
});

describe("a terminal session's members", () => {
  // Stubs for /proc (Linux) and ps (elsewhere): no real process is looked at, and nothing is signalled.
  const linux = (sessions: Record<number, number>): ProcessProbe => ({
    platform: "linux",
    self: 100,
    sessionOf: (pid) => sessions[pid] ?? null,
    pids: () => Object.keys(sessions).map(Number),
    ttyOf: () => null,
    pidsOnTty: () => [],
    startsOf: (pids) => new Map(pids.filter((pid) => pid in sessions).map((pid) => [pid, "since boot"])),
  });
  const elsewhere = (ttys: Record<number, string>): ProcessProbe => ({
    platform: "darwin",
    self: 100,
    sessionOf: () => null,
    pids: () => [],
    ttyOf: (pid) => ttys[pid] ?? null,
    pidsOnTty: (tty) =>
      Object.entries(ttys)
        .filter(([, t]) => t === tty)
        .map(([pid]) => Number(pid)),
    startsOf: (pids) => new Map(pids.filter((pid) => pid in ttys).map((pid) => [pid, "since boot"])),
  });

  it("on Linux, are the processes of the session the leader leads", () => {
    const probe = linux({ 100: 50, 101: 50, 500: 500, 501: 500, 502: 500 });
    assert.deepEqual(sessionMembers(500, probe)?.(), [500, 501, 502]);
  });

  it("on Linux, are nobody when the leader doesn't lead its own session (it shares ours)", () => {
    // A backend that skipped setsid: the leader is in session 50, ours. Listing it would reach the harness.
    assert.equal(sessionMembers(500, linux({ 100: 50, 101: 50, 500: 50 })), null);
    assert.equal(sessionMembers(500, linux({ 100: 50 })), null, "a leader that is gone");
  });

  it("elsewhere, are the processes on the leader's terminal, when that isn't ours", () => {
    assert.deepEqual(sessionMembers(500, elsewhere({ 100: "ttys001", 500: "ttys009", 501: "ttys009", 502: "ttys001" }))?.(), [500, 501]);
    assert.deepEqual(sessionMembers(500, elsewhere({ 100: "??", 500: "ttys009" }))?.(), [500], "we may have no terminal at all");
  });

  it("elsewhere, are nobody when the leader's terminal is ours, or it has none", () => {
    assert.equal(sessionMembers(500, elsewhere({ 100: "ttys001", 500: "ttys001", 501: "ttys001" })), null);
    assert.equal(sessionMembers(500, elsewhere({ 100: "ttys001", 500: "??" })), null);
    assert.equal(sessionMembers(500, elsewhere({ 100: "ttys001" })), null, "a leader that is gone");
  });

  it("elsewhere, are still listed after they lose the terminal, but not under a pid another process has taken", () => {
    // The leader (500) and a job (501) on ttys009; then the leader exits, and the job, still running, loses the
    // terminal (ps -t no longer lists it); then its pid goes to another process.
    let onTty = [500, 501];
    let starts = new Map([
      [500, "Sun Dec  6 04:00:00 2026"],
      [501, "Sun Dec  6 04:00:01 2026"],
    ]);
    const probe: ProcessProbe = {
      ...elsewhere({ 100: "ttys001", 500: "ttys009" }),
      pidsOnTty: () => onTty,
      startsOf: (pids) => new Map(pids.filter((pid) => starts.has(pid)).map((pid) => [pid, starts.get(pid)!])),
    };
    const members = sessionMembers(500, probe)!;
    assert.deepEqual(members(), [500, 501]);
    onTty = [];
    starts = new Map([[501, "Sun Dec  6 04:00:01 2026"]]);
    assert.deepEqual(members(), [501], "the job that outlived the leader");
    starts = new Map([[501, "Sun Dec  6 04:09:00 2026"]]);
    assert.deepEqual(members(), [], "pid 501 is someone else's now");
  });

  it("elsewhere, never take a process found on the terminal after the first listing: the terminal's name may be another's by then", () => {
    // The leader (500) and a job (501) that ignores the hangup, on ttys009. The leader exits, its terminal is freed,
    // and macOS gives the name to the next terminal opened anywhere: its program (600) shows on ttys009.
    let onTty = [500, 501];
    let starts = new Map([
      [500, "Mon Dec  7 12:00:00 2026"],
      [501, "Mon Dec  7 12:00:01 2026"],
    ]);
    const probe: ProcessProbe = {
      ...elsewhere({ 100: "ttys001", 500: "ttys009" }),
      pidsOnTty: () => onTty,
      startsOf: (pids) => new Map(pids.filter((pid) => starts.has(pid)).map((pid) => [pid, starts.get(pid)!])),
    };
    const members = sessionMembers(500, probe)!;
    assert.deepEqual(members(), [500, 501]);
    onTty = [600];
    starts = new Map([
      [501, "Mon Dec  7 12:00:01 2026"],
      [600, "Mon Dec  7 12:00:02 2026"],
    ]);
    assert.deepEqual(members(), [501], "the job that outlived the hangup, and not another terminal's program");
    // A leader gone by the first listing: whoever is on its terminal's name then may be another terminal's.
    onTty = [500, 501];
    starts = new Map([
      [500, "Mon Dec  7 12:00:00 2026"],
      [501, "Mon Dec  7 12:00:01 2026"],
    ]);
    const late = sessionMembers(500, probe)!;
    onTty = [600];
    starts = new Map([[600, "Mon Dec  7 12:00:02 2026"]]);
    assert.deepEqual(late(), [], "nobody: the leader had gone");
  });

  it("never lists 0 or 1", () => {
    assert.deepEqual(sessionMembers(500, linux({ 0: 500, 1: 500, 500: 500 }))?.(), [500]);
    assert.equal(sessionMembers(1, linux({ 1: 1 })), null);
  });
});

describe("a terminal's output", { skip: ptyBackend() ? false : "no PTY helper on this system" }, () => {
  let dir: ReturnType<typeof tempDir>;
  let shell: ShellSession;
  before(() => {
    dir = tempDir();
    shell = new ShellSession({ cwd: dir.path });
  });
  after(async () => {
    await shell.dispose();
    dir.cleanup();
  });

  it("can't make closing it signal a process it names", async () => {
    // A sacrificial process in a process group of its own, outside the terminal.
    const sleeper = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const pid = sleeper.pid!;
    try {
      assert.ok(alive(pid));
      const tools = defaultTools();
      const ctx: ToolContext = {
        root: dir.path,
        allowOutside: false,
        shell,
        files: localFiles,
        permissions: { ask: async () => true },
        state: newWorkState(),
        signal: new AbortController().signal,
        callId: "s",
      };
      // The program prints pid reports of its own: the plain form, and the form with a made-up nonce.
      const p = tools.prepare({
        id: "s",
        name: "terminal_start",
        arguments: JSON.stringify({
          command: `printf '\\033]7777;%s\\007' ${pid}; printf '\\033]7777;0123456789abcdef;%s\\007' ${pid}; echo forged; sleep 30`,
        }),
      });
      assert.ok(p.ok, p.ok ? "" : p.error);
      const started = await p.tool.run(p.args, ctx);
      assert.match(started.content, /forged/);
      const session = shell.terminals.list().at(-1)!;
      assert.notEqual(session.innerPid, pid, "the reported pid is the genuine one, not the program's");
      const close = tools.prepare({ id: "s", name: "terminal_close", arguments: JSON.stringify({ id: session.id }) });
      assert.ok(close.ok);
      await close.tool.run(close.args, ctx);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(alive(pid), true, "the sleeper the terminal named is still alive");
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  });
});
