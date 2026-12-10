/**
 * A command that isn't found (exit code 127): which name was missing, what is on PATH close to it, and the hint the
 * bash tool adds. One that is found, or fails some other way, is reported as before.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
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
    assert.equal(
      notFoundHint(["zz9"], ""),
      "[command not found: zz9: not installed, or not on PATH; nothing with a close name is (check with command -v zz9).]",
    );
  });

  it("takes from command-not-found only an answer: not its own 'not found', a missing database or a crash", () => {
    const managers = "manager apt-get\nmanager pip3\nmanager pip\nmanager npm\n";
    const cnf = (name: string, ...lines: string[]): string => lines.map((l) => `cnf ${name} ${l}\n`).join("");
    const nothing =
      "[command not found: zzq-no-such-tool: not installed, or not on PATH; nothing with a close name is (check with command -v zzq-no-such-tool). To install something: apt-get, pip3, pip, npm are here.]";
    // What ubuntu-latest's /usr/lib/command-not-found said for a name it doesn't know (CI run 47887753263).
    assert.equal(notFoundHint(["zzq-no-such-tool"], managers + cnf("zzq-no-such-tool", "zzq-no-such-tool: command not found")), nothing);
    assert.equal(
      notFoundHint(
        ["zzq-no-such-tool"],
        managers +
          cnf("zzq-no-such-tool", "Could not find command-not-found database. Run 'sudo apt update' to populate it.", "zzq-no-such-tool: command not found"),
      ),
      nothing,
    );
    assert.equal(
      notFoundHint(
        ["zzq-no-such-tool"],
        managers + cnf("zzq-no-such-tool", "Traceback (most recent call last):", "ModuleNotFoundError: No module named 'apt_pkg'"),
      ),
      nothing,
    );
    assert.equal(
      notFoundHint(
        ["ip"],
        cnf(
          "ip",
          "Command 'ip' is available in '/sbin/ip'",
          "The command could not be located because '/sbin' is not included in the PATH environment variable.",
          "ip: command not found",
        ),
      ),
      "[command not found: ip: Command 'ip' is available in '/sbin/ip' The command could not be located because '/sbin' is not included in the PATH environment variable.]",
    );
  });
});

describe("the bash tool, for a command that isn't found", () => {
  let dir: ReturnType<typeof tempDir>;
  /** What the probe (awk, sort, head, sed) and the shell's state save (mv) run: the PATH the tests give commands. */
  let tools: string;
  /** zzq-tool3, close to the missing zzq-tool. */
  let bin: string;
  const shells: ShellSession[] = [];
  before(() => {
    dir = tempDir();
    tools = join(dir.path, "tools");
    mkdirSync(tools);
    for (const name of ["awk", "sort", "head", "sed", "mv"]) {
      const found = (process.env.PATH ?? "")
        .split(delimiter)
        .map((d) => join(d, name))
        .find((p) => existsSync(p));
      assert.ok(found, `${name} isn't on PATH`);
      symlinkSync(found, join(tools, name));
    }
    bin = join(dir.path, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "zzq-tool3"), "#!/bin/sh\necho zzq-tool3\n");
    chmodSync(join(bin, "zzq-tool3"), 0o755);
  });
  after(async () => {
    for (const shell of shells) await shell.dispose();
    dir.cleanup();
  });
  const bash = async (command: string, shell = new ShellSession({ cwd: dir.path })): Promise<string> => {
    shells.push(shell);
    const ctx: ToolContext = {
      root: dir.path,
      allowOutside: false,
      shell,
      files: localFiles,
      permissions: { ask: async () => true },
      state: newWorkState(),
      signal: new AbortController().signal,
      callId: "c",
    };
    const p = defaultTools().prepare({ id: "c", name: "bash", arguments: JSON.stringify({ command }) });
    assert.ok(p.ok, p.ok ? "" : p.error);
    return (await p.tool.run(p.args, ctx)).content;
  };
  /**
   * A command's start: a PATH the test controls, so no host's commands come close to the made-up names, and no
   * command_not_found_handle from the environment. command-not-found, which the probe runs by its own path where the
   * system has it (ubuntu-latest does), has no answer for these names.
   */
  const onPath = (path: string): string => `export PATH="${path}"; unset -f command_not_found_handle; `;

  it("adds the hint: nothing close on PATH", async () => {
    const out = await bash(`${onPath(tools)}zzq-no-such-tool --version`);
    assert.match(
      out,
      /: zzq-no-such-tool: command not found\n\[exit code 127\]\n\[command not found: zzq-no-such-tool: not installed, or not on PATH; nothing with a close name is \(check with command -v zzq-no-such-tool\)\.\]$/,
    );
  });

  it("adds the hint: a close name on the PATH the command left", async () => {
    const out = await bash(`${onPath(`${bin}:${tools}`)}zzq-tool --version`);
    assert.match(out, /: zzq-tool: command not found\n\[exit code 127\]\n\[command not found: zzq-tool: not on PATH; there is zzq-tool3\.\]$/);
  });

  it("leaves the answer to a command_not_found_handle that gives one, and adds to one that only says not found", async (t) => {
    // bash calls the handle from version 4 on; macOS's /bin/bash is 3.2. Asked of the shell the tool runs commands in.
    const major = Number(/^\d+/.exec(await bash('echo "${BASH_VERSINFO:-0}"'))?.[0] ?? 0);
    if (major < 4) {
      t.skip(major ? `the tool's shell is bash ${major}, and bash calls command_not_found_handle from version 4 on` : "the tool's shell isn't bash");
      return;
    }
    const handle = (says: string): string => `command_not_found_handle() { echo "${says}" >&2; return 127; }; `;
    assert.equal(
      await bash(`${onPath(`${bin}:${tools}`)}${handle("Command '$1' not found, but can be installed with: apt install $1")}zzq-tool`),
      "Command 'zzq-tool' not found, but can be installed with: apt install zzq-tool\n[exit code 127]",
    );
    assert.equal(
      await bash(`${onPath(`${bin}:${tools}`)}${handle("$1: command not found")}zzq-tool`),
      "zzq-tool: command not found\n[exit code 127]\n[command not found: zzq-tool: not on PATH; there is zzq-tool3.]",
    );
  });

  it("looks in a subshell: nothing of its own is left in the shell the model uses", async () => {
    const shell = new ShellSession({ cwd: dir.path });
    await bash("zzq-no-such-tool", shell);
    assert.equal(
      await bash('echo "[${m-unset}][${n-unset}][${c-unset}][${d-unset}][$PWD]"', shell),
      `[unset][unset][unset][unset][${dir.path}]\n[exit code 0]`,
    );
  });

  it("leaves a command that is found, or fails otherwise, as it was", async () => {
    assert.equal(await bash("ls >/dev/null; echo found"), "found\n[exit code 0]");
    assert.equal(await bash("echo nope; exit 1"), "nope\n[exit code 1]");
  });
});
