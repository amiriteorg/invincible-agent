/**
 * The terminal tools against real programs in real pseudo-terminals: a REPL, a password prompt, a curses UI, vim,
 * and the PTY fallback. A test whose program isn't installed is skipped, saying so.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { ptyBackend, resetPtyBackend } from "../src/tools/terminal/pty.ts";
import { newWorkState, type ToolContext, type ToolResult } from "../src/tools/types.ts";
import { tempDir } from "./helpers/run.ts";

const has = (cmd: string, args: string[] = ["--version"]): boolean => spawnSync(cmd, args, { stdio: "ignore", timeout: 5000 }).status === 0;
const python = has("python3");
const curses = python && has("python3", ["-c", "import curses"]);
const vim = has("vim");
const noPty = ptyBackend() ? false : "no PTY helper on this system (script or python3)";

const tools = defaultTools();
let dir: ReturnType<typeof tempDir>;
let shell: ShellSession;

const ctx = (): ToolContext => ({
  root: dir.path,
  allowOutside: false,
  shell,
  files: localFiles,
  permissions: { ask: async () => true },
  state: newWorkState(),
  signal: new AbortController().signal,
  callId: "t",
});

async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const p = tools.prepare({ id: "t", name, arguments: JSON.stringify(args) });
  assert.ok(p.ok, p.ok ? "" : p.error);
  return p.tool.run(p.args, ctx());
}

/** Starts a terminal and returns its id. */
async function start(args: Record<string, unknown>): Promise<{ id: string; result: ToolResult }> {
  const result = await call("terminal_start", args);
  assert.equal(result.isError, false, result.content);
  return { id: /^\[(term\d+)/.exec(result.content)![1]!, result };
}

/**
 * Looks at a terminal again, a second at a time, until its program has exited (within `ms`). terminal_send without
 * wait_for returns once the output pauses, which a loaded machine can reach before the program has ended.
 */
async function untilExited(id: string, ms = 15_000): Promise<ToolResult> {
  const until = Date.now() + ms;
  let r = await call("terminal_send", { id, wait_seconds: 1 });
  while (!/ · exited with code /.test(r.content) && Date.now() < until) r = await call("terminal_send", { id, wait_seconds: 1 });
  return r;
}

before(() => {
  dir = tempDir();
  shell = new ShellSession({ cwd: dir.path });
});
after(async () => {
  await shell.dispose();
  dir.cleanup();
});

describe("terminal tools", { skip: noPty }, () => {
  it("runs a REPL: types, reads the answer, interrupts with Ctrl-C", { skip: !python && "python3 isn't installed" }, async () => {
    const { id, result } = await start({ command: "python3 -q", rows: 12, cols: 60 });
    assert.match(result.content, /^\[term\d+ · python3 -q · running · 12×60/);
    assert.match(result.content, />>> ?$/m);
    // wait_for returns as soon as its text appears: the prompt after the answer comes a moment later, so wait for both.
    const answer = await call("terminal_send", { id, input: "6*7\n", wait_for: "^42\\n>>>" });
    assert.match(answer.content, /^>>> 6\*7\n42\n>>>/m);
    await call("terminal_send", { id, input: "import time; time.sleep(60)\n", wait_seconds: 0.5 });
    const interrupted = await call("terminal_send", { id, input: "<C-c>", wait_for: "KeyboardInterrupt" });
    assert.match(interrupted.content, /KeyboardInterrupt/);
    const closed = await call("terminal_close", { id });
    assert.match(closed.content, new RegExp(`^Closed ${id}\\.`));
  });

  it("answers a password prompt and a confirmation, as ssh and installers ask, with the password never shown", async () => {
    writeFileSync(
      join(dir.path, "login.sh"),
      [
        '[ -t 0 ] || { echo "no terminal"; exit 9; }',
        "read -r -p 'Username: ' user",
        "read -r -s -p 'Password: ' pass; echo",
        "read -r -p 'Save? [y/N] ' ok",
        'if [ "$user:$pass:$ok" = "admin:s3cret:y" ]; then echo saved > saved.txt; echo "saved for $user"; else echo "not saved"; exit 1; fi',
      ].join("\n"),
    );
    const { id } = await start({ command: "bash login.sh", rows: 10, cols: 60 });
    await call("terminal_send", { id, input: "admin\n", wait_for: "Password:" });
    const asked = await call("terminal_send", { id, input: "s3cret\n", wait_for: "Save\\?" });
    assert.doesNotMatch(asked.content, /s3cret/, "the password isn't echoed: a real terminal, with echo off");
    const done = await call("terminal_send", { id, input: "y\n", wait_for: "saved for admin" });
    assert.match(done.content, /saved for admin/);
    assert.equal(readFileSync(join(dir.path, "saved.txt"), "utf8"), "saved\n");
    const after = await untilExited(id);
    assert.match(after.content, /exited with code 0/);
  });

  it("drives a full-screen curses program with the arrow keys", { skip: !curses && "python3 with curses isn't installed" }, async () => {
    writeFileSync(
      join(dir.path, "menu.py"),
      [
        "import curses",
        "def main(w):",
        "    curses.curs_set(0)",
        "    items, sel = ['Option A', 'Option B', 'Option C'], 0",
        "    while True:",
        "        w.erase(); w.border(); w.addstr(1, 2, 'Pick one:')",
        "        for i, it in enumerate(items): w.addstr(3 + i, 4, ('> ' if i == sel else '  ') + it)",
        "        w.refresh(); k = w.getch()",
        "        if k == curses.KEY_UP: sel = (sel - 1) % 3",
        "        elif k == curses.KEY_DOWN: sel = (sel + 1) % 3",
        "        elif k in (10, 13, curses.KEY_ENTER): return items[sel]",
        "open('choice.txt', 'w').write(curses.wrapper(main) + '\\n')",
      ].join("\n"),
    );
    const { id, result } = await start({ command: "python3 menu.py", rows: 10, cols: 40 });
    const lines = result.content.split("\n").slice(1);
    assert.equal(lines[0], `┌${"─".repeat(38)}┐`, "the border is drawn as box characters");
    assert.equal(lines[3], "│   > Option A                         │");
    assert.match(result.content, /full-screen/);
    const moved = await call("terminal_send", { id, input: "<Down><Down>", wait_for: "> Option C" });
    assert.match(moved.content, /│   > Option C/);
    await call("terminal_send", { id, input: "<Enter>", wait_seconds: 2 });
    assert.match((await untilExited(id)).content, /exited with code 0/, "the menu wrote its choice and ended");
    assert.equal(readFileSync(join(dir.path, "choice.txt"), "utf8"), "Option C\n");
  });

  it("edits a file in vim", { skip: !vim && "vim isn't installed" }, async () => {
    writeFileSync(join(dir.path, "notes.txt"), "alpha foo\nbeta foo\n");
    const { id, result } = await start({ command: "vim -u NONE -N notes.txt", rows: 12, cols: 60 });
    assert.match(result.content, /^alpha foo\nbeta foo$/m);
    const replaced = await call("terminal_send", { id, input: ":%s/foo/bar/g<Enter>", wait_for: "^alpha bar\\nbeta bar$" });
    assert.match(replaced.content, /^alpha bar\nbeta bar$/m);
    await call("terminal_send", { id, input: ":wq<Enter>", wait_seconds: 3 });
    const quit = await untilExited(id);
    assert.match(quit.content, /exited with code 0/);
    assert.equal(readFileSync(join(dir.path, "notes.txt"), "utf8"), "alpha bar\nbeta bar\n");
  });

  it("has the size asked for, and starts in bash's directory with its variables", async () => {
    mkdirSync(join(dir.path, "sub"), { recursive: true });
    await call("bash", { command: "cd sub && export GREETING=hello-from-bash" });
    const { result } = await start({ command: "stty size; pwd; echo \"$GREETING $TERM\"; [ -t 0 ] && echo is-a-tty; sleep 0.2", rows: 20, cols: 200 });
    assert.match(result.content, new RegExp(`^20 200\\n${join(dir.path, "sub").replace(/[/.]/g, "\\$&")}\\nhello-from-bash xterm-256color\\nis-a-tty$`, "m"));
    await call("bash", { command: "cd .." });
  });

  it("keeps hidden keys out of the terminal too", async () => {
    process.env.IA_TERMINAL_SECRET = "terminal-secret-0123456789";
    const hiding = new ShellSession({ cwd: dir.path, hideEnv: ["IA_TERMINAL_SECRET"], hideValues: ["terminal-secret-0123456789"] });
    try {
      const session = await hiding.terminals.start('echo "[${IA_TERMINAL_SECRET:-}]"; env | grep -c terminal-secret; sleep 0.2', 10, 60);
      await session.waitFor({ maxMs: 5000, settleMs: 500 });
      assert.match(session.screen.text(), /^\[\]\n0$/m);
    } finally {
      delete process.env.IA_TERMINAL_SECRET;
      await hiding.dispose();
    }
  });

  it("waits for a program that is slow to show anything, rather than return a blank screen", async () => {
    const started = Date.now();
    const { id, result } = await start({ command: "sleep 1.5; echo ready-after-a-while; sleep 30" });
    assert.match(result.content, /^ready-after-a-while$/m, "the first output, not a blank screen");
    assert.ok(Date.now() - started < 4500, "and no longer than it takes to settle after it");
    await call("terminal_close", { id });
  });

  it("reports how a program exited, and takes no input after", async () => {
    const { id, result } = await start({ command: "echo bye; exit 3" });
    assert.match(result.content, /exited with code 3/);
    const refused = await call("terminal_send", { id, input: "hello\n" });
    assert.equal(refused.isError, true);
    assert.match(refused.content, new RegExp(`${id} has exited; it takes no more input`));
  });

  it("says when what it waited for didn't come", async () => {
    const { id } = await start({ command: "bash --norc --noprofile" });
    const waited = await call("terminal_send", { id, input: "echo something\n", wait_for: "never-printed", wait_seconds: 1 });
    assert.match(waited.content, /\[\/never-printed\/ did not appear within 1\.\d s\]/);
    assert.match(waited.content, /^something$/m);
    await call("terminal_close", { id });
  });

  it("matches wait_for as literal text too: a prompt ending in $ is found at once", async () => {
    const { id } = await start({ command: "PS1='deploy@box:~$ ' bash --norc --noprofile" });
    const started = Date.now();
    const r = await call("terminal_send", { id, input: "echo token-123\n", wait_for: "deploy@box:~$ " });
    assert.ok(Date.now() - started < 5000, `found in ${Date.now() - started} ms, not after the wait ran out`);
    assert.doesNotMatch(r.content, /did not appear/);
    assert.match(r.content, /^token-123$/m);
    // (yes/no/[fingerprint])? is not a valid-looking regular expression for what it means, but it is on the screen.
    const q = await call("terminal_send", { id, input: "echo 'Continue (yes/no/[fingerprint])?'\n", wait_for: "(yes/no/[fingerprint])?" , wait_seconds: 5 });
    assert.doesNotMatch(q.content, /did not appear/);
    await call("terminal_close", { id });
  });

  it("shows what scrolled past since the last look", async () => {
    const { id } = await start({ command: "bash --norc --noprofile", rows: 10, cols: 40 });
    const out = await call("terminal_send", { id, input: "for i in $(seq 1 30); do echo line-$i; done\n", wait_for: "line-30" });
    assert.match(out.content, /\[\d+ lines scrolled off the top since you last looked:\]\n(?:.*\n)*line-1\n/);
    assert.match(out.content, /\[the screen now:\][\s\S]*line-30/);
    await call("terminal_close", { id });
  });

  it("stops everything in the terminal when it closes, background jobs included", async () => {
    const { id } = await start({ command: "bash --norc --noprofile" });
    // The job says its own pid: "$!" in a typed line is history expansion to bash 3.2 (macOS's /bin/bash), not a pid.
    const bg = await call("terminal_send", { id, input: "sh -c 'echo bg=$$; exec sleep 413' &\n", wait_for: "bg=\\d+" });
    const fg = await call("terminal_send", { id, input: "sh -c 'echo fg=$$; exec sleep 414'\n", wait_for: "fg=\\d+" });
    const pids = [Number(/bg=(\d+)/.exec(bg.content)![1]), Number(/fg=(\d+)/.exec(fg.content)![1])];
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    assert.deepEqual(pids.map(alive), [true, true]);
    const closed = await call("terminal_close", { id });
    // The helper put the program in a session of its own, so the close reached the whole session, not the fallback.
    assert.doesNotMatch(closed.content, /confirmed/);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(pids.map(alive), [false, false], `still alive: ${pids.filter(alive).join(", ")}`);
  });

  it("stops a job that ignores the hangup too, though the shell and the helper have gone", async () => {
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const { id } = await start({ command: "bash --norc --noprofile" });
    const out = await call("terminal_send", { id, input: `sh -c 'trap "" HUP; echo "job=$$"; exec sleep 415' &\n`, wait_for: "job=\\d+" });
    const pid = Number(/job=(\d+)/.exec(out.content)![1]);
    try {
      assert.equal(alive(pid), true);
      const closed = await call("terminal_close", { id });
      assert.doesNotMatch(closed.content, /confirmed/);
      for (let waited = 0; alive(pid) && waited < 3000; waited += 50) await new Promise((r) => setTimeout(r, 50));
      assert.equal(alive(pid), false, "the job that ignored the hangup was stopped too");
    } finally {
      if (alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  it("explains an unknown terminal id", async () => {
    const r = await call("terminal_send", { id: "term99", input: "x" });
    assert.equal(r.isError, true);
    assert.match(r.content, /There is no terminal "term99"\. Terminals: term1/);
  });

  it("works through python3's pty module where there is no script", { skip: !python && "python3 isn't installed" }, async () => {
    const saved = process.env.INVINCIBLE_AGENT_PTY;
    process.env.INVINCIBLE_AGENT_PTY = "python";
    resetPtyBackend();
    try {
      assert.equal(ptyBackend()?.kind, "python");
      const { id, result } = await start({ command: "stty size; [ -t 0 ] && echo is-a-tty; read -r -p 'name? ' n; echo \"hi $n\"", rows: 15, cols: 50 });
      assert.match(result.content, /^15 50\nis-a-tty\nname\?/m);
      const done = await call("terminal_send", { id, input: "pty\n", wait_for: "hi pty" });
      assert.match(done.content, /hi pty/);
    } finally {
      if (saved === undefined) delete process.env.INVINCIBLE_AGENT_PTY;
      else process.env.INVINCIBLE_AGENT_PTY = saved;
      resetPtyBackend();
    }
  });
});
