/**
 * A command that isn't found (exit code 127): which name was missing, what is on PATH close to it, and the hint the
 * bash tool adds. One that is found, or fails some other way, is reported as before.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { defaultTools } from "../src/tools/index.ts";
import { missingCommands, nearNames, notFoundHint } from "../src/tools/notfound.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type ToolContext } from "../src/tools/types.ts";
import { tempDir } from "./helpers/run.ts";

describe("a command that isn't found", () => {
  it("is named from what the shell said: bash, sh, zsh, env, timeout", () => {
    assert.deepEqual(missingCommands("/tmp/invincible-agent-x/cmd-3.sh: line 1: pyhton: command not found\n"), ["pyhton"]);
    assert.deepEqual(missingCommands("bash: rg: command not found\nbash: fd: command not found\n"), ["rg", "fd"]);
    assert.deepEqual(missingCommands("sh: 1: g++: not found\n"), ["g++"]);
    assert.deepEqual(missingCommands("zsh: command not found: node\n"), ["node"]);
    assert.deepEqual(missingCommands("env: 'python': No such file or directory\n"), ["python"]);
    assert.deepEqual(missingCommands("timeout: failed to run command 'cargo': No such file or directory\n"), ["cargo"]);
  });

  it("is never a path, nor anything a shell would expand", () => {
    assert.deepEqual(missingCommands("bash: ./run.sh: No such file or directory\n"), []);
    assert.deepEqual(missingCommands("bash: line 1: $(touch x): command not found\n"), []);
    assert.deepEqual(missingCommands("bash: a;b: command not found\n"), []);
    assert.deepEqual(missingCommands("all good\n"), []);
  });

  it("is matched to close names: another version, a known other name, a letter or a swap away", () => {
    const path = ["python3", "python3.11", "pip3", "gcc", "gcc-12", "fdfind", "ls", "cat"];
    assert.deepEqual(nearNames("python", path), ["python3", "python3.11"]);
    assert.deepEqual(nearNames("pyhton", path), ["python3", "python3.11"]);
    assert.deepEqual(nearNames("pip", path), ["pip3"]);
    assert.deepEqual(nearNames("cc", path), ["gcc"]);
    assert.deepEqual(nearNames("fd", path), ["fdfind"]);
    assert.deepEqual(nearNames("gcc-13", path), ["gcc", "gcc-12"]);
    assert.deepEqual(nearNames("cargo", path), []);
  });

  it("gets a hint in one line: the close names, or that nothing close is there, and the package managers", () => {
    assert.equal(
      notFoundHint(["python"], "cmd python3\ncmd pydoc3\nmanager apt-get\nmanager pip3\n"),
      "[command not found: python: not on PATH; there is python3. To install something: apt-get, pip3 are here.]",
    );
    assert.equal(
      notFoundHint(["cargo"], "manager apt-get\ncnf cargo Command 'cargo' not found, but can be installed with:\ncnf cargo \ncnf cargo apt install cargo\n"),
      "[command not found: cargo: Command 'cargo' not found, but can be installed with: apt install cargo. To install something: apt-get is here.]",
    );
    assert.equal(notFoundHint(["zz9"], ""), "[command not found: zz9: not installed, or not on PATH; nothing with a close name is (check with command -v zz9).]");
  });
});

describe("the bash tool, for a command that isn't found", () => {
  let dir: ReturnType<typeof tempDir>;
  const shells: ShellSession[] = [];
  before(() => {
    dir = tempDir();
  });
  after(async () => {
    for (const shell of shells) await shell.dispose();
    dir.cleanup();
  });
  const bash = async (command: string, shell = new ShellSession({ cwd: dir.path })): Promise<string> => {
    shells.push(shell);
    const ctx: ToolContext = { root: dir.path, allowOutside: false, shell, files: localFiles, permissions: { ask: async () => true }, state: newWorkState(), signal: new AbortController().signal, callId: "c" };
    const p = defaultTools().prepare({ id: "c", name: "bash", arguments: JSON.stringify({ command }) });
    assert.ok(p.ok, p.ok ? "" : p.error);
    return (await p.tool.run(p.args, ctx)).content;
  };

  it("adds the hint: nothing close on PATH", async () => {
    const out = await bash("zzq-no-such-tool --version");
    assert.match(out, /\[exit code 127\]/);
    assert.match(out, /\n\[command not found: zzq-no-such-tool: not installed, or not on PATH; nothing with a close name is \(check with command -v zzq-no-such-tool\)\./);
  });

  it("adds the hint: a close name on the PATH the command left", async () => {
    const bin = join(dir.path, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "mytoolz3"), "#!/bin/sh\necho mytoolz3\n");
    chmodSync(join(bin, "mytoolz3"), 0o755);
    const out = await bash(`export PATH="${bin}:$PATH"; mytoolz --version`);
    assert.match(out, /\[command not found: mytoolz: not on PATH; there is mytoolz3\./);
  });

  it("looks in a subshell: nothing of its own is left in the shell the model uses", async () => {
    const shell = new ShellSession({ cwd: dir.path });
    await bash("zzq-no-such-tool", shell);
    assert.equal(await bash('echo "[${m-unset}][${n-unset}][${c-unset}][${d-unset}][$PWD]"', shell), `[unset][unset][unset][unset][${dir.path}]\n[exit code 0]`);
  });

  it("leaves a command that is found, or fails otherwise, as it was", async () => {
    assert.equal(await bash("ls >/dev/null; echo found"), "found\n[exit code 0]");
    assert.equal(await bash("echo nope; exit 1"), "nope\n[exit code 1]");
  });
});
