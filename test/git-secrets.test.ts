/**
 * The check before a command that commits or pushes: what it could send out (the changes since HEAD, the files git
 * would add, and for a push the commits no remote has) is searched for credentials. Such a command is refused in a
 * headless run and asked about in ACP, with the file and line named and the value never shown. Real git repositories
 * in a temporary folder, the bash tool run through the registry as the loop runs it.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { headlessPermissions } from "../src/headless.ts";
import { defaultTools } from "../src/tools/index.ts";
import { localFiles } from "../src/tools/paths.ts";
import { ShellSession } from "../src/tools/shell.ts";
import { newWorkState, type Permission, type PermissionGate, type ToolContext, type ToolResult } from "../src/tools/types.ts";
import { secretFinder } from "../src/util/secrets.ts";
import { tempDir } from "./helpers/run.ts";
import { FAKE } from "./helpers/secrets.ts";

/** A value the run knows is secret (its API key, a hidden key variable's value), made at run time. */
const KNOWN = ["run", "-secret-", "value-", "4815162342"].join("");
const registry = defaultTools();
let dir: ReturnType<typeof tempDir>;

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repository with one commit, and settings that keep the machine's own (signing, hooks) out of it. */
function repo(name: string): string {
  const path = join(dir.path, name);
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q");
  git(path, "config", "user.email", "test@example.com");
  git(path, "config", "user.name", "Test");
  git(path, "config", "commit.gpgsign", "false");
  git(path, "config", "core.hooksPath", ".git/no-hooks");
  writeFileSync(join(path, "app.py"), "print('hello')\n");
  git(path, "add", "-A");
  git(path, "commit", "-qm", "first");
  return path;
}

async function bash(command: string, cwd: string, permissions: PermissionGate = headlessPermissions): Promise<ToolResult> {
  const shell = new ShellSession({ cwd });
  try {
    const ctx: ToolContext = {
      root: cwd,
      allowOutside: false,
      shell,
      files: localFiles,
      permissions,
      state: newWorkState(),
      signal: new AbortController().signal,
      callId: "t1",
      findSecrets: secretFinder([KNOWN]),
    };
    const p = registry.prepare({ id: "t1", name: "bash", arguments: JSON.stringify({ command }) });
    if (!p.ok) return { content: p.error, isError: true };
    return await p.tool.run(p.args, ctx);
  } finally {
    await shell.dispose();
  }
}

before(() => {
  dir = tempDir();
});
after(() => dir.cleanup());

describe("the credential check before a commit or a push", () => {
  it("refuses a commit that would add a value the run knows is secret, naming the file and line, never the value", async () => {
    const r = repo("known");
    writeFileSync(join(r, "settings.env"), `MODE=dev\nTOKEN=${KNOWN}\n`);
    const result = await bash("git add -A && git commit -qm 'add settings'", r);
    assert.equal(result.isError, true);
    assert.equal(result.errorKind, "secret");
    assert.match(result.content, /^Not run: this would commit what looks like a credential:\n- settings\.env:2: a key from the environment\n/);
    assert.ok(!result.content.includes(KNOWN), "the value is never shown");
    assert.equal(git(r, "rev-list", "--count", "HEAD"), "1", "nothing was committed");
    assert.equal(git(r, "status", "--porcelain"), "?? settings.env", "nothing was staged either: the command didn't run");
  });

  it("refuses a push of a commit no remote has that holds a token of a well-known format, naming the commit", async () => {
    const remote = join(dir.path, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    const r = repo("push");
    git(r, "remote", "add", "origin", remote);
    git(r, "push", "-q", "origin", "HEAD:main");
    writeFileSync(join(r, "ci.yml"), `steps:\n  token: ${FAKE.github}\n`);
    git(r, "add", "-A");
    git(r, "commit", "-qm", "ci");
    const sha = git(r, "rev-parse", "--short", "HEAD");
    const result = await bash("git push -q origin HEAD:main", r);
    assert.equal(result.errorKind, "secret");
    assert.match(result.content, new RegExp(`^Not run: this would push what looks like a credential:\\n- ci\\.yml:2 \\(commit ${sha}\\): GitHub token\\n`));
    assert.ok(!result.content.includes(FAKE.github));
    assert.equal(git(remote, "rev-list", "--count", "main"), "1", "nothing was pushed");
  });

  it("looks only at what the push sends: another local branch's commits aren't going out", async () => {
    const remote = join(dir.path, "remote2.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    const r = repo("push-side");
    git(r, "remote", "add", "origin", remote);
    git(r, "push", "-q", "origin", "HEAD:main");
    const here = git(r, "rev-parse", "--abbrev-ref", "HEAD");
    git(r, "checkout", "-q", "-b", "side");
    writeFileSync(join(r, "fixture.txt"), `${FAKE.stripe}\n`);
    git(r, "add", "-A");
    git(r, "commit", "-qm", "side fixture");
    git(r, "checkout", "-q", here);
    writeFileSync(join(r, "readme.md"), "hello\n");
    git(r, "add", "-A");
    git(r, "commit", "-qm", "readme");
    const mine = await bash("git push -q origin HEAD:main", r);
    assert.equal(mine.isError, false, mine.content);
    assert.equal(git(remote, "rev-list", "--count", "main"), "2", "this branch's commit went out");
    const side = await bash("git push -q origin side", r);
    assert.equal(side.errorKind, "secret", "the side branch's own push is checked");
    assert.match(side.content, /- fixture\.txt:1 \(commit [0-9a-f]+\): Stripe key\n/);
  });

  it("lets a commit through when nothing going out holds one: an ignored file, a line taken out", async () => {
    const r = repo("clean");
    writeFileSync(join(r, ".gitignore"), ".env\n");
    writeFileSync(join(r, ".env"), `TOKEN=${KNOWN}\n`);
    writeFileSync(join(r, "old.txt"), `keep\n${FAKE.aws}\n`);
    git(r, "add", "-A");
    git(r, "commit", "-qm", "before");
    writeFileSync(join(r, "old.txt"), "keep\n");
    const result = await bash("git add -A && git commit -qm 'take the key out'", r);
    assert.equal(result.isError, false, result.content);
    assert.equal(git(r, "rev-list", "--count", "HEAD"), "3");
  });

  it("checks the repository a command moves to: cd, and git -C", async () => {
    const r = repo(join("parent", "sub"));
    writeFileSync(join(r, "key.pem"), `${FAKE.key}\n`);
    const parent = join(dir.path, "parent");
    const viaCd = await bash("cd sub && git add -A && git commit -qm key", parent);
    assert.equal(viaCd.errorKind, "secret");
    assert.match(viaCd.content, /\n- sub\/key\.pem:1: private key\n/, "shown from the working directory");
    const viaC = await bash("git -C sub add -A && git -C sub commit -qm key", parent);
    assert.equal(viaC.errorKind, "secret");
    assert.equal(git(r, "rev-list", "--count", "HEAD"), "1");
  });

  it("asks in ACP instead, naming where and never the value: a yes runs the command, a no refuses it", async () => {
    const r = repo("acp");
    writeFileSync(join(r, "notes.md"), `the key: ${KNOWN}\n`);
    const asked: { kind: Permission; title: string }[] = [];
    const answers = [false, true];
    const gate: PermissionGate = {
      async ask(kind, request) {
        asked.push({ kind, title: request.title });
        return kind === "secret" ? answers.shift()! : true;
      },
    };
    const no = await bash("git add -A && git commit -qm notes", r, gate);
    assert.equal(no.errorKind, "secret");
    assert.deepEqual(asked, [
      {
        kind: "secret",
        title: "Run git add -A && git commit -qm notes (it would commit what looks like a credential: notes.md:1, a key from the environment)",
      },
    ]);
    const yes = await bash("git add -A && git commit -qm notes", r, gate);
    assert.equal(yes.isError, false, yes.content);
    assert.equal(git(r, "rev-list", "--count", "HEAD"), "2", "allowed: committed");
    assert.equal(asked.length, 2, "asked once each time, not again as a plain command");
  });

  it("runs none of the programs a repository's config or attributes name: diff drivers, filters, fsmonitor, an external diff", async () => {
    const remote = join(dir.path, "remote3.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    const r = repo("configured");
    git(r, "remote", "add", "origin", remote);
    git(r, "push", "-q", "origin", "HEAD:main");
    writeFileSync(join(r, ".gitattributes"), "*.txt diff=probe filter=probe\n*.cfg filter=proc\n");
    writeFileSync(join(r, "notes.txt"), "plain\n");
    writeFileSync(join(r, "app.cfg"), "a = 1\n");
    git(r, "add", ".gitattributes", "notes.txt", "app.cfg");
    git(r, "commit", "-qm", "attributes");
    writeFileSync(join(r, "ci.yml"), `token: ${FAKE.github}\n`);
    git(r, "add", "ci.yml");
    git(r, "commit", "-qm", "ci");
    writeFileSync(join(r, "notes.txt"), `plain\nkey ${KNOWN}\n`);
    writeFileSync(join(r, "app.cfg"), "a = 2\n");
    // Only now the programs, so that a mark can only come from the check's own git calls: each marks it ran.
    const marks = join(dir.path, "configured-marks");
    const scripts = join(dir.path, "configured-scripts");
    mkdirSync(marks);
    mkdirSync(scripts);
    const program = (name: string, rest: string): string => {
      const path = join(scripts, name);
      writeFileSync(path, `#!/bin/sh\ntouch '${join(marks, name)}'\n${rest}\n`);
      chmodSync(path, 0o755);
      return path;
    };
    git(r, "config", "diff.probe.textconv", program("textconv", 'cat "$1"'));
    git(r, "config", "diff.probe.command", program("diff-command", "exit 0"));
    git(r, "config", "diff.external", program("external", "exit 0"));
    git(r, "config", "filter.probe.clean", program("clean", "cat"));
    git(r, "config", "filter.probe.smudge", program("smudge", "cat"));
    git(r, "config", "filter.probe.required", "true");
    git(r, "config", "filter.proc.process", program("process", "exit 1"));
    git(r, "config", "core.fsmonitor", program("fsmonitor", "exit 1"));
    const commit = await bash("git add -A && git commit -qm more", r);
    assert.equal(commit.errorKind, "secret", commit.content);
    assert.match(commit.content, /\n- notes\.txt:2: a key from the environment\n/, "found in the file as it is, its filter not run");
    const push = await bash("git push -q origin HEAD:main", r);
    assert.equal(push.errorKind, "secret", push.content);
    assert.match(push.content, /\n- ci\.yml:1 \(commit [0-9a-f]+\): GitHub token\n/);
    assert.deepEqual(readdirSync(marks), [], "no program the repository names ran");
  });

  it("looks only at commits for a push: changes not committed aren't going out", async () => {
    const remote = join(dir.path, "remote4.git");
    execFileSync("git", ["init", "-q", "--bare", remote]);
    const r = repo("push-uncommitted");
    git(r, "remote", "add", "origin", remote);
    writeFileSync(join(r, "draft.env"), `TOKEN=${KNOWN}\n`);
    const push = await bash("git push -q origin HEAD:main", r);
    assert.equal(push.isError, false, push.content);
    assert.equal(git(remote, "rev-list", "--count", "main"), "1");
  });

  it("refuses in a headless run, where there is no one to ask", async () => {
    const request = { toolCallId: "t1", title: "Run git push", toolKind: "execute" as const, rawInput: {} };
    assert.equal(await headlessPermissions.ask("secret", request), false);
    assert.equal(await headlessPermissions.ask("command", request), true);
  });
});
