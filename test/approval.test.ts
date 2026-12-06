/**
 * How a shell command is graded for approval: which only read (accept-edits runs them without asking), and which
 * stay inside the working directory.
 */
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { blockedBy, insideRoot, readLine, readsOnly } from "../src/tools/approval.ts";
import { tempDir } from "./helpers/run.ts";

describe("shell commands graded for approval", () => {
  it("are read as the shell splits them: quotes, separators, redirections, substitutions, comments and heredocs", () => {
    assert.deepEqual(readLine(`grep -E "a|b" 'x;y' && ls # rm -rf ~`).commands, [["grep", "-E", "a|b", "x;y"], ["ls"]]);
    assert.deepEqual(readLine("cat <<'EOF' | wc -l\nrm -rf /\nEOF\nls").commands, [["cat"], ["wc", "-l"], ["ls"]], "a heredoc's body isn't a command");
    assert.deepEqual(readLine("echo $(rm -rf x) `id`").commands, [["echo"], ["rm", "-rf", "x"], ["id"]], "substitutions are read too");
    const line = readLine("ls 2>&1 >/dev/null; cat a > b");
    assert.deepEqual(line.commands, [["ls"], ["cat", "a"]]);
    assert.equal(line.writes, true, "to b");
    assert.equal(readLine("ls 2>&1 2>/dev/null &>/dev/null").writes, false, "to /dev/null, or another descriptor");
    assert.equal(readLine("ls & rm x").background, true);
    assert.equal(readLine("echo $HOME").expands, true);
    assert.equal(readLine("grep '$HOME' f").expands, false, "single quotes keep it literal");
    assert.deepEqual(readLine("wc -l < in.txt <<< 'a string'").inputs, [{ text: "in.txt", bare: "in.txt" }], "a file read with <, not a here-string");
    assert.deepEqual(readLine(`ls 'a*' b*`).bare, [["ls", "__", "b*"]], "quoted characters can't expand");
    assert.deepEqual(readLine(`echo "$HOME/*" '$x'`).bare, [["echo", "$______", "__"]], "in double quotes, $ still expands");
  });

  it("read only: plain readers, with nothing that writes, runs another command, or expands", () => {
    for (const command of [
      "ls -la",
      "cat a.txt | head -5",
      `grep -rn "foo|bar" src`,
      "wc -l notes.txt 2>/dev/null",
      "ls missing 2>&1 | head",
      "find . -name '*.ts' -type f",
      "rg -n TODO src",
      "cd src && ls",
      "echo done; pwd",
      "sort -u names.txt",
      "head -n 5 a.txt # the start",
      "jq .name package.json",
      "diff a.txt b.txt",
      "cat <<EOF\nrm -rf /\nEOF",
      "cat <<'EOF'\n$(rm -rf x) $HOME\nEOF",
      "tail -n 20 log.txt\n",
      "wc -l < notes.txt",
    ]) {
      assert.equal(readsOnly(command), true, command);
    }
    for (const command of [
      "",
      "echo x > f",
      "cat a >> b",
      "ls >& out",
      "ls & rm -rf ~",
      "ls; rm -rf ~",
      "ls\nrm -rf x",
      "echo $(rm -rf ~)",
      "echo `id`",
      "cat <(ls)",
      "echo $SECRET",
      "find . -delete",
      "find . -exec rm {} ;",
      "env rm -rf x",
      "FOO=1 ls",
      "sudo ls",
      "awk '{print}' f",
      "sed -n 1p f",
      "git status",
      "rg --pre ./x foo",
      "sort -o out in",
      "sort -ro out in",
      "uniq in out",
      "xxd in out",
      "tree -o out",
      "date -s 2020-01-01",
      "file -C -m magic",
      "printenv",
      "ps eww",
      "./ls",
      "python3 -c 'print(1)'",
      "cat 'unclosed",
      "cat <<EOF > out\nx\nEOF",
      "cat <<EOF\n$(rm -rf x)\nEOF",
      "cat <<EOF\n$HOME\nEOF",
      "jq -n env",
      "jq -n '$ENV.HOME'",
      "jq 'include \"x\"; .'",
    ]) {
      assert.equal(readsOnly(command), false, command);
    }
  });

  it("are blocked by a rule naming their program and first words, through wrappers, sh -c, eval, find -exec and git's own options", () => {
    const rules = [["git", "push"], ["npm", "publish"], ["rm"]];
    for (const [command, rule] of [
      ["git push origin main", "git push"],
      ["sudo -u root git -C repo -c a=b push", "git push"],
      ["cd x && /usr/bin/git push", "git push"],
      ["FOO=1 nice -n 5 git push", "git push"],
      ["timeout -s KILL 10 git push", "git push"],
      ["bash -lc 'npm publish --tag next'", "npm publish"],
      ["eval git push", "git push"],
      ["find . -name x -exec rm {} \\;", "rm"],
      ["ls | xargs -0 -n 1 rm", "rm"],
      ["echo $(git push)", "git push"],
      ["if true; then git push; fi", "git push"],
      ["bash <<EOF\ngit push\nEOF", "git push"],
      [`echo "pushed: $(git push)"`, "git push"],
      ['echo "`npm publish`"', "npm publish"],
      [`echo "$(echo "$(git push)")"`, "git push"],
    ] as const) {
      assert.equal(blockedBy(command, rules), rule, command);
    }
    for (const command of ["git log --grep push", "git pushx", "echo git push", "grep -r 'npm publish' .", "cat <<EOF\ngit push\nEOF", "npm run publish", "printf rm"]) {
      assert.equal(blockedBy(command, rules), null, command);
    }
    assert.equal(blockedBy("rm -rf x", []), null, "no rules, nothing blocked");
  });

  it("stay inside the working directory: every path a reader names resolves there, links followed", () => {
    const dir = tempDir();
    try {
      const root = join(dir.path, "root");
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(dir.path, "secret.txt"), "FAKE-SECRET");
      writeFileSync(join(root, "a.txt"), "a");
      symlinkSync(join(dir.path, "secret.txt"), join(root, "leak"));
      symlinkSync(dir.path, join(root, "up"));
      writeFileSync(join(root, "src", "b.txt"), "b");
      symlinkSync(join(dir.path, "secret.txt"), join(root, "src", "leak2"));
      for (const command of [
        "cat a.txt",
        "ls",
        "cat src/missing.txt",
        `cat ${join(root, "a.txt")}`,
        "find . -name '*.txt'",
        "cd src && ls",
        "grep -rn foo",
        "echo /etc",
        "grep -E 'a..b' a.txt",
        "ls src/*",
        "wc -l < a.txt",
        "ls --color=auto",
      ]) {
        assert.equal(insideRoot(command, root, root), true, command);
      }
      const secret = join(dir.path, "secret.txt");
      for (const command of [
        `cat ${secret}`,
        "cat leak",
        "cat up/secret.txt",
        "cat ../secret.txt",
        "cat ~/.ssh/id_rsa",
        "ls /",
        "cd",
        "cd -",
        "cd up && ls",
        `grep -f${secret} a.txt`,
        "cat ~other/x",
        `cat < ${secret}`,
        "cat {..,x}/secret.txt",
        "cat .*/secret.txt",
        "cat [.][.]/secret.txt",
        `date -f ${secret}`,
        "wc --files0-from=../list",
        // A cd along the line: paths from every folder it may be in by then.
        "cd src && cat leak2",
        "cd missing; cat leak",
        "cd src && wc -l < b.txt",
        `cat "$HOME/.ssh/id_rsa"`,
        "cat \"`echo /etc`/passwd\"",
      ]) {
        assert.equal(insideRoot(command, root, root), false, command);
      }
      assert.equal(insideRoot("ls", dir.path, root), false, "from a folder outside it");
      assert.equal(insideRoot("cd src && cat b.txt", root, root), true, "a cd inside, then a file there");
    } finally {
      dir.cleanup();
    }
  });
});
