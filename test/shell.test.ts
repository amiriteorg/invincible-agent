import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type ToolContext } from "../src/tools/types.ts";
import { looksOnly } from "../src/tools/bash.ts";
import { guardedKill } from "../src/util/kill.ts";
import { tempDir } from "./helpers/run.ts";

let dir: ReturnType<typeof tempDir>;
let shell: ShellSession;
const run = (command: string, timeoutMs = 10_000) => shell.run(command, { timeoutMs });

before(() => {
  dir = tempDir();
  mkdirSync(join(dir.path, "sub"));
  process.env.IA_TEST_SECRET_NAME = "secret-value-0123456789";
  process.env.IA_TEST_OTHER = "visible";
  shell = new ShellSession({ cwd: dir.path, hideEnv: ["IA_TEST_SECRET_NAME"], hideValues: ["secret-value-0123456789"] });
});
after(async () => {
  await shell.dispose();
  delete process.env.IA_TEST_SECRET_NAME;
  delete process.env.IA_TEST_OTHER;
  dir.cleanup();
});

describe("the shell session", () => {
  it("runs a command and reports output and exit code", async () => {
    const r = await run("echo out; echo err >&2; exit 3");
    assert.equal(r.output, "out\nerr\n");
    assert.equal(r.exitCode, 3);
    assert.equal(r.timedOut, false);
  });

  it("keeps the directory, variables, functions and aliases between commands", async () => {
    await run("cd sub && export GREETING=hello && LOCAL=kept && greet() { echo \"$GREETING $1\"; } && alias ll='echo aliased'");
    assert.equal(shell.cwd, join(dir.path, "sub"));
    const r = await run('pwd; echo "$GREETING $LOCAL"; greet world; ll');
    assert.equal(r.output, `${join(dir.path, "sub")}\nhello kept\nhello world\naliased\n`);
    await run("cd ..");
    assert.equal(shell.cwd, dir.path);
  });

  it("keeps state even when the command fails or exits", async () => {
    const r = await run("export AFTER_EXIT=yes; cd sub; exit 7");
    assert.equal(r.exitCode, 7);
    assert.equal((await run('echo "$AFTER_EXIT"; pwd')).output, `yes\n${join(dir.path, "sub")}\n`);
    await run("cd ..");
  });

  it("is non-interactive: stdin is empty, pagers are cat, CI is set", async () => {
    const r = await run('read -r line; echo "read:[$line] exit:$?"; echo "$CI $PAGER $GIT_PAGER $DEBIAN_FRONTEND"');
    assert.equal(r.output, "read:[] exit:1\n1 cat cat noninteractive\n");
  });

  it("hides the API key from commands, by name and by value", async () => {
    const r = await run('echo "[$IA_TEST_SECRET_NAME] [$IA_TEST_OTHER]"; env | grep -c secret-value || true');
    assert.equal(r.output, "[] [visible]\n0\n");
  });

  it("kills the command and everything it started on timeout, and keeps its state", async () => {
    await run("export BEFORE_TIMEOUT=1");
    const started = Date.now();
    const r = await run('sleep 30 & echo "bg=$!"; sh -c \'echo "fg=$$"; exec sleep 30\'; echo never', 500);
    assert.equal(r.timedOut, true);
    assert.ok(Date.now() - started < 5000);
    assert.doesNotMatch(r.output, /never/);
    // Both sleeps are gone, the one started with & too (the command's whole process group was killed).
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const pid of [/bg=(\d+)/, /fg=(\d+)/].map((re) => Number(re.exec(r.output)![1]))) {
      assert.throws(() => process.kill(pid, 0), `pid ${pid} is gone`);
    }
    assert.equal((await run('echo "$BEFORE_TIMEOUT"')).output, "1\n");
  });

  it("keeps whole outputs on disk up to its limit, the oldest going first, the newest always kept", async () => {
    const tight = new ShellSession({ cwd: dir.path, maxKeptBytes: 100 });
    try {
      const paths = ["a", "b", "c"].map((c) => tight.keepOutput(c.repeat(60)));
      assert.deepEqual(
        paths.map((p) => existsSync(p)),
        [false, false, true],
        "60 bytes each, 100 at most: only the newest is left",
      );
      const big = tight.keepOutput("z".repeat(500));
      assert.ok(existsSync(big), "one over the whole limit is kept");
      assert.equal(existsSync(paths[2]!), false, "and what came before it goes");
    } finally {
      await tight.dispose();
    }
  });

  it("keeps the head and tail of long output, noting the total, and the whole output in a file it names", async () => {
    const small = new ShellSession({ cwd: dir.path, maxOutputChars: 2000 });
    try {
      const r = await small.run('for i in $(seq 1 5000); do echo "line $i"; done', { timeoutMs: 10_000 });
      assert.ok(r.truncated);
      assert.match(r.output, /^line 1\nline 2\n/);
      const note =
        /\n(\[\.\.\. about [\d,]+ bytes not shown here\. The whole output, 48,893 bytes as the command wrote it, is in (\S+): read it with read \(offset and limit\) or search it with grep\.\])\nline \d+\n/.exec(
          r.output,
        );
      assert.ok(note, r.output.slice(900, 1300));
      assert.match(r.output, /line 5000\n$/);
      assert.ok(r.output.length - note[1]!.length < 2100, "the head and tail within the limit");
      const whole = readFileSync(note[2]!, "utf8");
      assert.equal(whole.length, 48_893);
      assert.ok(whole.startsWith("line 1\n") && whole.endsWith("line 5000\n"), "the whole output, kept");
      // Output below the read window is cut by characters, with lines counted.
      const mid = await small.run('for i in $(seq 1 400); do echo "line $i"; done', { timeoutMs: 10_000 });
      const midNote = /characters \(\d+ lines\) not shown here\. The whole output, [\d,]+ characters \(\d+ lines\), is in (\S+): read it/.exec(mid.output);
      assert.ok(midNote, mid.output.slice(900, 1300));
      assert.ok(readFileSync(midNote[1]!, "utf8").includes("line 400\n"));
    } finally {
      await small.dispose();
    }
  });

  it("cleans progress bars and colors, and collapses repeated lines", async () => {
    const r = await run("printf '\\033[32mgreen\\033[0m\\n'; printf '10%%\\r50%%\\r100%%\\n'; for i in 1 2 3 4 5 6; do echo same; done");
    assert.equal(r.output, "green\n100%\nsame\n[the line above repeats 5 more times]\n");
  });

  it("leaves a process started with & running when the command returns, and says so", async () => {
    const r = await run("(sleep 2; echo late) & echo started");
    assert.equal(r.timedOut, false);
    assert.equal(r.leftRunning, true);
    assert.ok(r.logPath && existsSync(r.logPath));
  });
});

describe("a command that outlasts the wait", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("goes on as a background job: its output so far now, the rest later, and its cd and variables aren't kept", async () => {
    const before = shell.cwd;
    const r = await shell.run("echo start; sleep 2; echo end; cd /; export MOVED=1", { timeoutMs: 10_000, detachAfterMs: 400 });
    assert.match(String(r.movedTo), /^bg\d+$/);
    assert.ok(r.durationMs < 2000, `returned after ${r.durationMs} ms, before the command ended`);
    assert.equal(r.exitCode, null);
    assert.equal(r.timedOut, false);
    const job = shell.job(r.movedTo!)!;
    assert.equal(job.moved, true);
    assert.equal(job.done, false);
    const rest = await shell.readJob(job, 10_000);
    // However far it got by the wait (a slow machine may not have printed "start" yet), nothing is lost or repeated.
    assert.equal(r.output + rest.output, "start\nend\n");
    assert.equal(job.done, true);
    assert.equal(job.exitCode, 0);
    // Its state, saved when it ended, would have overwritten what later commands set: it isn't saved.
    const after = await run('echo "${MOVED:-unset} $PWD"');
    assert.equal(after.output, `unset ${before}\n`);
  });

  it("is still killed at its own timeout", async () => {
    const r = await shell.run("echo a; sleep 30", { timeoutMs: 1500, detachAfterMs: 300 });
    const job = shell.job(r.movedTo!)!;
    await shell.readJob(job, 10_000);
    assert.equal(job.done, true);
    assert.equal(job.timedOut, true);
  });

  it("is stopped when the session ends, while a job started in the background is left running", async () => {
    const own = new ShellSession({ cwd: dir.path });
    const moved = await own.run("sleep 30", { timeoutMs: 60_000, detachAfterMs: 300 });
    const movedPid = own.job(moved.movedTo!)!.pid;
    const kept = own.startBackground("sleep 30");
    try {
      await own.dispose({ keepBackground: true });
      assert.equal(alive(movedPid), false, "the moved command was stopped");
      assert.equal(alive(kept.pid), true, "the background job was kept");
    } finally {
      guardedKill(-kept.pid, "SIGKILL");
      rmSync(dirname(kept.logPath), { recursive: true, force: true });
    }
  });
});

describe("background jobs", () => {
  const tools = defaultTools();
  const ctx = (): ToolContext => ({
    root: dir.path,
    allowOutside: false,
    shell,
    files: localFiles,
    permissions: { ask: async () => true },
    state: newWorkState(),
    signal: new AbortController().signal,
    callId: "b1",
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const p = tools.prepare({ id: "b1", name, arguments: JSON.stringify(args) });
    assert.ok(p.ok, p.ok ? "" : p.error);
    return p.tool.run(p.args, ctx());
  };

  it("starts, reads, waits for, and kills a job", async () => {
    const started = await call("bash", { command: "echo ready; while true; do echo tick; sleep 0.2; done", run_in_background: true });
    assert.match(started.content, /^Started job bg\d+ \(pid \d+\)\. It is running\./);
    assert.match(started.content, /ready/);
    const id = /job (bg\d+)/.exec(started.content)![1]!;
    const more = await call("bash_output", { id, wait_seconds: 1 });
    assert.match(more.content, /tick/);
    assert.match(more.content, new RegExp(`\\[${id} is still running`));
    const killed = await call("bash_kill", { id });
    assert.match(killed.content, new RegExp(`Stopped ${id}`));
    const after = await call("bash_output", { id });
    assert.match(after.content, /exited/);
  });

  it("waits for a job to finish and reports its exit code", async () => {
    const started = await call("bash", { command: "sleep 2; echo finished; exit 4", run_in_background: true });
    assert.match(started.content, /No output yet/);
    const id = /job (bg\d+)/.exec(started.content)![1]!;
    const done = await call("bash_output", { id, wait_seconds: 10 });
    assert.match(done.content, /finished/);
    assert.match(done.content, new RegExp(`\\[${id} exited with code 4`));
  });

  it("returns from a command given a long timeout once the wait is over, the command going on as a job", async () => {
    const p = defaultTools({ foregroundWaitS: 1 }).prepare({
      id: "m1",
      name: "bash",
      arguments: JSON.stringify({ command: "echo begun; sleep 3; echo over", timeout: 60 }),
    });
    assert.ok(p.ok);
    const r = await p.tool.run(p.args, ctx());
    assert.ok(!r.isError, r.content);
    assert.match(
      r.content,
      /^begun\n\[still running after 1\.0 s, so it goes on in the background as job (bg\d+), killed at its timeout \(60 s\) if it hasn't ended\./,
    );
    assert.match(r.content, /bash_output \{"id": "bg\d+", "wait_seconds": \d+\}/);
    const id = /as job (bg\d+)/.exec(r.content)![1]!;
    const rest = await call("bash_output", { id, wait_seconds: 10 });
    assert.match(rest.content, /^over\n/);
    assert.match(rest.content, new RegExp(`\\[${id} exited with code 0`));
  });

  it("explains an unknown job id", async () => {
    const p = tools.prepare({ id: "b1", name: "bash_output", arguments: '{"id": "bg99"}' });
    assert.ok(p.ok);
    const r = await p.tool.run(p.args, ctx());
    assert.ok(r.isError);
    assert.match(r.content, /There is no background job "bg99"\. Jobs: bg1/);
  });

  it("formats results for the model, with a hint on timeout", async () => {
    const r = await call("bash", { command: "sleep 5", timeout: 1 });
    assert.ok(r.isError);
    assert.match(r.content, /\[timed out after 1 s: the command and every process it started were killed\. If it needs longer, pass a larger timeout/);
    const ok = await call("bash", { command: "echo hi" });
    assert.equal(ok.content, "hi\n[exit code 0]");
    const none = await call("bash", { command: "true" });
    assert.equal(none.content, "(no output)\n[exit code 0]");
  });
});

describe("what counts as checking", () => {
  it("tells looking from running", () => {
    for (const c of ["ls -la", "cat a.txt | head", "git status && git diff", "grep -rn foo src", "sed -n '1,10p' f"]) assert.equal(looksOnly(c), true, c);
    for (const c of ["npm test", "python3 main.py", "make", "cat a | python3 -", "sed -i s/a/b/ f", "git commit -m x"]) assert.equal(looksOnly(c), false, c);
  });

  it("counts showing a changed data file, but not a changed source file", async () => {
    const tools = defaultTools();
    const state = newWorkState();
    state.editedSinceRun.add("data.csv");
    state.editedSinceRun.add("src/app.py");
    const context: ToolContext = {
      root: dir.path,
      allowOutside: false,
      shell,
      files: localFiles,
      permissions: { ask: async () => true },
      state,
      signal: new AbortController().signal,
      callId: "x",
    };
    const p = tools.prepare({ id: "x", name: "bash", arguments: '{"command": "cat data.csv src/app.py"}' });
    assert.ok(p.ok);
    await p.tool.run(p.args, context);
    assert.deepEqual([...state.editedSinceRun], ["src/app.py"]);
    const q = tools.prepare({ id: "x", name: "bash", arguments: '{"command": "python3 -c pass"}' });
    assert.ok(q.ok);
    await q.tool.run(q.args, context);
    assert.equal(state.editedSinceRun.size, 0);
    assert.equal(readFileSync(join(dir.path, "sub", ".keep"), { flag: "a+" }).length, 0);
  });

  it("doesn't count reading a job started before the change as checking it", async () => {
    const tools = defaultTools();
    const state = newWorkState();
    const context: ToolContext = {
      root: dir.path,
      allowOutside: false,
      shell,
      files: localFiles,
      permissions: { ask: async () => true },
      state,
      signal: new AbortController().signal,
      callId: "y",
    };
    const step = async (name: string, args: Record<string, unknown>) => {
      state.seq++;
      const p = tools.prepare({ id: "y", name, arguments: JSON.stringify(args) });
      assert.ok(p.ok, p.ok ? "" : p.error);
      return p.tool.run(p.args, context);
    };
    const started = await step("bash", { command: "sleep 5", run_in_background: true });
    const id = /job (bg\d+)/.exec(started.content)![1]!;
    await step("write", { path: "after-job.py", content: "print(1)\n" });
    await step("bash_output", { id });
    assert.deepEqual([...state.editedSinceRun], ["after-job.py"], "the old job says nothing about the new change");
    await step("bash_kill", { id });
  });
});
