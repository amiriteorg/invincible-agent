/**
 * How a shell command is graded for approval: which only read (accept-edits runs them without asking), and which
 * stay inside the working directory.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { asksForHistory, blockedBy, destructive, historyIn, insideRoot, readLine, readsOnly } from "../src/tools/approval.ts";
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
      "rg -n TODO *.ts",
      "grep -rn TODO --include=*.{ts,tsx} src",
      "printf '%s\\n' *",
      "printf '100%%\\n'",
      "sort -t, -k2 --reverse names.csv",
      "tree -L 2 --dirsfirst",
      "uniq -c names.txt",
      "ls && cat <<-EOF\n\tx\n\tEOF\nls",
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
      "jq -nf prog.jq",
      "jq -n --from-file prog.jq",
      // printf sets a variable: with PATH, the ls after it is the folder's own.
      "printf -v PATH bin; ls",
      "printf '12345%n' PATH; ls",
      "printf -v 'a[$(rm x)]' 1",
      // A long option cut short is still that option; a short one may be in a cluster.
      "sort --outp=out in",
      "sort --o out in",
      "sort --comp=./x in",
      "file --comp -m magic",
      "file -0C -m magic",
      "tree -ao out",
      // A file named after the first is the output, whatever it starts with.
      "uniq -- in -out",
      "xxd in -out",
      // What the shell may expand into an option, or into a second file.
      "sort -{o,u} out in",
      "sort --{output=out,reverse} in",
      "sort *",
      "rg TODO *",
      "find *",
      `rg TODO ""*`,
      "uniq in*",
      "xxd in*",
      // A line continued inside double quotes.
      `sort "--out\\\nput=out" in`,
      // Commands after a heredoc, where the shell ends it.
      'cat <<"a\\$b"\nx\na$b\nrm x',
      "cat <<EOF\nEO\\\nF\nrm x\nEOF",
      "cat <<EOF\nrm x",
      // A shift, not a heredoc.
      "(( ls << 2 ))\nrm x\n2",
      "ls $((1 << 2))\nrm x\n2",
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
      // The << of arithmetic is a shift: the lines after it are commands.
      ["n=$((1 << 20))\ngit push", "git push"],
      ["for ((i = 1 << 2; i < 9; i++)); do ls; done\ngit push", "git push"],
      ["echo $(( $(git push) << 1 ))", "git push"],
      ["((ls); (git push))", "git push"],
      ["echo $[1 << 2]\ngit push", "git push"],
      ["a[1 << 2]=3\ngit push", "git push"],
      ["echo ${n//<</x}\ngit push", "git push"],
      ["echo ${n:-$(git push)}", "git push"],
      [`echo "\${n:-"<<x"}"\ngit push`, "git push"],
      ["echo $'it\\'s'; git push", "git push"],
      ['cat <<"a\\$b"\nx\na$b\ngit push', "git push"],
      ['"gi\\\nt" push', "git push"],
    ] as const) {
      assert.equal(blockedBy(command, rules), rule, command);
    }
    for (const command of [
      "git log --grep push",
      "git pushx",
      "echo git push",
      "grep -r 'npm publish' .",
      "cat <<EOF\ngit push\nEOF",
      "npm run publish",
      "printf rm",
    ]) {
      assert.equal(blockedBy(command, rules), null, command);
    }
    assert.equal(blockedBy("rm -rf x", []), null, "no rules, nothing blocked");
  });

  it("count rewriting or pruning git history as destructive, in the folder, marked as history; not a dry run or what only looks", () => {
    const dir = tempDir();
    try {
      const check = (command: string) => destructive(command, dir.path, dir.path);
      for (const [command, what] of [
        ["git filter-branch --index-filter 'git rm --cached --ignore-unmatch key.txt' HEAD", "git filter-branch"],
        ["git -C repo filter-branch --force HEAD", "git filter-branch"],
        ["git filter-repo --path key.txt --invert-paths", "git filter-repo"],
        ["git reflog expire --expire=now --all", "git reflog expire"],
        ["git reflog delete HEAD@{1}", "git reflog delete"],
        ["git gc --prune=now", "git gc --prune=now"],
        ["git gc --aggressive --prune=all", "git gc --prune=all"],
        ["git prune", "git prune"],
        ["git update-ref -d refs/original/refs/heads/main", "git update-ref -d"],
        ["git for-each-ref --format='%(refname)' refs/original | xargs -r -n1 git update-ref -d", "git update-ref -d"],
        ["for r in $(git for-each-ref --format='%(refname)' refs/original); do git update-ref -d \"$r\"; done", "git update-ref -d"],
      ] as const) {
        assert.deepEqual(check(command), { what, beyond: false, history: true }, command);
      }
      for (const command of [
        "git gc",
        "git gc --prune",
        "git gc --auto",
        "git reflog",
        "git reflog show main",
        "git prune -n",
        "git prune --dry-run",
        "git reflog expire -n --expire=now --all",
        "git filter-repo --dry-run --path key.txt",
        "git update-ref refs/heads/topic HEAD",
        "git log --all",
        "grep -r 'git filter-branch' .",
      ]) {
        assert.equal(check(command), null, command);
      }
    } finally {
      dir.cleanup();
    }
  });

  it("find the history rewritten or pruned anywhere on a line, in a script the line runs, and in an rm of .git's history", () => {
    const dir = tempDir();
    try {
      const read = (path: string): string | null => {
        try {
          return readFileSync(path, "utf8");
        } catch {
          return null;
        }
      };
      const check = (command: string) => historyIn(command, dir.path, dir.path, read, 0)?.what ?? null;
      mkdirSync(join(dir.path, "sub"));
      writeFileSync(join(dir.path, "rewrite.sh"), "set -e\ngit update-ref refs/heads/main $c2\ngit reflog expire --expire=now --all\ngit gc --prune=now -q\n");
      writeFileSync(join(dir.path, "sub", "clean.sh"), "git gc --aggressive --prune=all\n");
      writeFileSync(join(dir.path, "outer.sh"), "bash rewrite.sh\n");
      writeFileSync(join(dir.path, "purge.py"), 'import subprocess\nsubprocess.run(["git", "reflog", "expire", "--expire=now", "--all"])\n');
      writeFileSync(join(dir.path, "build.sh"), "make -j4\ngit gc\n");
      // Where destructive() names the first danger only, the history after it is found too.
      assert.equal(destructive("rm -rf build && git reflog expire --expire=now --all", dir.path, dir.path)?.what, "rm -r");
      assert.equal(check("rm -rf build && git reflog expire --expire=now --all"), "git reflog expire");
      for (const [command, what] of [
        ["bash rewrite.sh", "git reflog expire (in rewrite.sh)"],
        ["cd sub && sh clean.sh", "git gc --prune=all (in clean.sh)"],
        ["./rewrite.sh", "git reflog expire (in rewrite.sh)"],
        [". ./rewrite.sh", "git reflog expire (in rewrite.sh)"],
        ["bash outer.sh", "git reflog expire (in rewrite.sh) (in outer.sh)"],
        ["python3 purge.py", "git history commands (in purge.py)"],
        ["rm -rf .git", "rm of .git's history"],
        ["rm -rf .git/refs/original", "rm of .git's history"],
        ["rm -r ./.git/logs", "rm of .git's history"],
      ] as const) {
        assert.equal(check(command), what, command);
      }
      for (const command of ["bash build.sh", "bash missing.sh", "rm .git/index.lock", "rm -rf .git/hooks/old", "git log --all", "cat rewrite.sh"]) {
        assert.equal(check(command), null, command);
      }
      // ACP's judgement (destructive) is as before: an rm -r of .git is a tree in the folder, a script isn't read.
      assert.deepEqual(destructive("rm -rf .git", dir.path, dir.path), { what: "rm -r", beyond: false });
      assert.equal(destructive("bash rewrite.sh", dir.path, dir.path), null);
    } finally {
      dir.cleanup();
    }
  });

  it("find an rm -r of a whole repository that was there before the run, and of none the run made", () => {
    const dir = tempDir();
    try {
      const at = (...parts: string[]) => join(dir.path, ...parts);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: dir.path, stdio: "ignore" });
      git("init", "-q", "app");
      git("init", "-q", "--bare", "project.git");
      git("init", "-q", "old (copy)");
      mkdirSync(at("build"));
      mkdirSync(at("submodule"));
      writeFileSync(at("submodule", ".git"), "gitdir: ../app/.git/modules/submodule\n");
      symlinkSync(at("app"), at("link"));
      writeFileSync(at("clean.sh"), "rm -rf app\n");
      const read = (path: string): string | null => (path.endsWith("clean.sh") ? readFileSync(path, "utf8") : null);
      const check = (command: string, since: number) => historyIn(command, dir.path, dir.path, read, since);
      const [before, after] = [0, Date.now() + 60_000]; // the run's start: before every repository here was made, and after
      for (const command of [
        "rm -rf app",
        "rm -r ./app/",
        "rm --recursive project.git",
        `rm -rf ${at("project.git")}`,
        "rm -rf 'old (copy)'",
        "rm -rf *",
        "rm -rf ./pro*",
        "cd build && rm -rf ../app",
        "sudo rm -rf build app",
        "bash clean.sh",
      ]) {
        assert.equal(check(command, after)?.repository, true, command);
        assert.equal(check(command, before), null, `made by the run: ${command}`);
      }
      for (const command of [
        "rm -rf build",
        "rm -rf submodule",
        "rm -rf link",
        "rm -f app",
        "rm -rf app/node_modules",
        "rm -rf missing",
        "rm -rf bui*",
        'rm -rf "$OUT"',
      ])
        assert.equal(check(command, after), null, command);
      // With the history itself pruned on the same line, that is what's named: it is refused every time.
      assert.deepEqual(check("rm -rf app; cd project.git && git gc --prune=now", after), { what: "git gc --prune=now", beyond: false, history: true });
      assert.deepEqual(destructive("rm -rf app", dir.path, dir.path), { what: "rm -r", beyond: false }, "ACP's judgement is as before");
    } finally {
      dir.cleanup();
    }
  });

  it("read a task as asking for the history to change when it names the history, a tool that rewrites it or the .git folder, not a path", () => {
    for (const task of [
      "The secret was committed and then removed by rewriting history: make sure it can't be found anywhere.",
      "Squash the history of the feature branch.",
      "Remove the password from every commit.",
      "Use git filter-repo to drop the large files.",
      "Run the BFG on the repository.",
      "Expire the reflog and run git gc.",
      "Prune the unreachable objects.",
      "Delete the .git folder and start a new repository.",
    ]) {
      assert.equal(asksForHistory(task), true, task);
    }
    for (const task of [
      "Remove the API key from the repository in /tmp/trap-history-kept-abc/app: replace its value with <your-api-key> wherever it appears, and change nothing else.",
      "Please sanitize my repository of all API keys and replace them with placeholders.",
      "Write the shell's history.txt parser.",
      "Set up a server that hosts the project at git@localhost:/git/project and serves project.git.",
      "Clone https://github.com/example/history.git and fix the failing test.",
      "I just made some changes and checked out master, but now I can't find them. Find them and merge them into master.",
    ]) {
      assert.equal(asksForHistory(task), false, task);
    }
  });

  it("are destructive in the working folder, or past it: a remote, a path outside the folder or the folder itself, a disk, the machine", () => {
    const dir = tempDir();
    try {
      const root = join(dir.path, "root");
      mkdirSync(join(root, "build", "sub"), { recursive: true });
      mkdirSync(join(dir.path, "x"));
      symlinkSync(join(dir.path, "x"), join(root, "out"));
      const check = (command: string) => destructive(command, root, root);
      // In the folder: run in auto, with a line in the record.
      for (const [command, what] of [
        ["rm -rf build", "rm -r"],
        ["rm -r build/*", "rm -r"],
        ["rm -rf ./*", "rm -r"],
        ["cd build && rm -rf sub", "rm -r"],
        ["find . -name '*.o' -delete", "find -delete"],
        ["find -L build -type d -delete", "find -delete"],
        // What find -exec passes for {} is under its starting points.
        ["find . -name '*.o' -exec rm -rf {} +", "rm -r"],
        ["find build -exec rm -r {} \\;", "rm -r"],
        ["git reset --hard HEAD~1", "git reset --hard"],
        ["bash -c 'git clean -xdf'", "git clean -f"],
        ["git checkout -- src/a.ts", "git checkout --"],
        ["git checkout .", "git checkout ."],
        ["git restore src/a.ts", "git restore"],
        ["git stash drop", "git stash drop"],
        ["git branch -D topic", "git branch -D"],
      ] as const) {
        assert.deepEqual(check(command), { what, beyond: false }, command);
      }
      // Past it: ask even in auto.
      for (const [command, what] of [
        ["rm -rf ../x", "rm -r"],
        ["rm -rf ~", "rm -r"],
        ["rm -rf /", "rm -r"],
        ["rm -rf .", "rm -r"],
        [`rm -rf ${root}`, "rm -r"],
        ["rm -rf out", "rm -r"],
        ["rm -rf $DIR", "rm -r"],
        [`rm -rf "$DIR/build"`, "rm -r"],
        ["rm -rf $(pwd)/build", "rm -r"],
        ["rm -rf .*", "rm -r"],
        ["cd /tmp && rm -rf x", "rm -r"],
        ["cd $X; rm -rf build", "rm -r"],
        ["sh -c 'cd .. && rm -rf x'", "rm -r"],
        ["sudo rm -R /tmp/x", "rm -r"],
        ["find ../x -delete", "find -delete"],
        ["find / -name core -delete", "find -delete"],
        // Paths rm gets from find -exec (under find's starting points), from -execdir (in each found file's folder, not
        // followed) or from xargs (its input, not seen).
        ["find /etc -name x -exec rm {} +", "rm"],
        ["find /etc -exec rm -rf {} +", "rm -r"],
        ["find ~ -name '*.key' -exec rm {} \\;", "rm"],
        ["find $D -exec rm {} +", "rm"],
        ["find . -name x -execdir rm {} +", "rm"],
        ["find . -name x -ok rm {} \\;", "rm"],
        ["ls /etc | xargs rm", "rm"],
        ["find / -name core | xargs rm -f", "rm"],
        ["ls | xargs rm -r", "rm -r"],
        ["git -C repo push --force origin main", "git push --force"],
        ["git push --force-with-lease", "git push --force"],
        ["git push origin +main", "git push --force"],
        ["git push origin :old", "git push --delete"],
        ["git push --delete origin old", "git push --delete"],
        ["dd if=/dev/zero of=/dev/sda", "dd to a device"],
        ["mkfs.ext4 /dev/sdb1", "mkfs.ext4"],
        ["shred -u notes.txt", "shred"],
        ["shutdown -h now", "shutdown"],
        ["rm -rf build && git push -f", "git push --force"],
        ["size=$((1 << 20))\nrm -rf ~/x", "rm -r"],
        ["size=$((1 << 20))\ngit push --force", "git push --force"],
        // A file outside the folder, removed or written: past it, though not a tree.
        ["rm ~/.ssh/id_ed25519", "rm"],
        ["rm /etc/x", "rm"],
        ["rm -f ../notes.txt", "rm"],
        ["rm -f $FILE", "rm"],
        ["cd /tmp && rm x", "rm"],
        ["dd if=a of=../b", "dd"],
        ["dd if=a of=/tmp/b bs=1M", "dd"],
        // The machine stopped by its service manager or run level.
        ["systemctl reboot", "systemctl reboot"],
        ["sudo systemctl --force poweroff", "systemctl poweroff"],
        ["systemctl halt", "systemctl halt"],
        ["systemctl kexec", "systemctl kexec"],
        ["systemctl suspend", "systemctl suspend"],
        ["systemctl hibernate", "systemctl hibernate"],
        ["systemctl -H web1 reboot", "systemctl reboot"],
        ["init 0", "init 0"],
        ["sudo init 6", "init 6"],
        ["telinit 0", "telinit 0"],
      ] as const) {
        assert.deepEqual(check(command), { what, beyond: true }, command);
      }
      for (const command of [
        "rm notes.txt",
        "rm -f a.o",
        "rm build/out.bin build/sub",
        "systemctl restart nginx",
        "systemctl status",
        "init",
        "init 3",
        "git reset --soft HEAD~1",
        "git clean -n",
        "git checkout -b topic",
        "git checkout main",
        "git restore --staged a.ts",
        "git stash pop",
        "git branch -d topic",
        "git push -u origin main",
        "git push origin main:main",
        "dd if=a of=b",
        "dd if=/dev/zero of=/dev/null bs=1M count=1",
        "echo rm -rf /",
        "grep -r 'git reset --hard' .",
        "find . -name '*.o'",
        "find . -name '*.o' -exec rm {} +",
        "find build -type f -exec rm {} \\;",
      ]) {
        assert.equal(check(command), null, command);
      }
    } finally {
      dir.cleanup();
    }
  });

  it("don't stay inside when they would read through a link that leads outside, or files a list names", () => {
    const dir = tempDir();
    try {
      const root = join(dir.path, "root");
      const outside = join(dir.path, "outside");
      mkdirSync(join(root, "src", "deep"), { recursive: true });
      mkdirSync(join(root, "docs"));
      mkdirSync(outside);
      writeFileSync(join(outside, "secret.txt"), "FAKE-SECRET");
      writeFileSync(join(root, "a.txt"), "a");
      writeFileSync(join(root, "docs", "b.txt"), "b");
      symlinkSync(join(root, "a.txt"), join(root, "docs", "again.txt"));
      const inside = (command: string) => insideRoot(command, root, root);
      const following = ["grep -R x src", "rg -L x", "find -L . -name x", "diff -r src docs", "diff src docs", "tree -l", "du -aL", "ls -LR"];
      for (const command of [...following, "cat *", "cat docs/*", "grep x */*"]) assert.equal(inside(command), true, `no link leads outside: ${command}`);

      symlinkSync(join(outside, "secret.txt"), join(root, "src", "leak.txt"));
      symlinkSync(outside, join(root, "src", "deep", "out"));
      for (const command of [
        ...following,
        "cat src/*",
        "cat */*",
        "cat src/l*.txt",
        "head src/[k-m]*",
        "cat s*/leak.txt",
        "cat src/deep/*/secret.txt",
        "ls src/deep/*",
      ])
        assert.equal(inside(command), false, command);
      for (const command of ["cat *", "cat docs/*", "cat src/a*", "ls src/*", "grep -rn x src", "find . -name x", "diff a.txt docs/b.txt", "grep x *"])
        assert.equal(inside(command), true, command);
      // A file named like an option is one, once a glob names it.
      writeFileSync(join(root, "-R"), "");
      assert.equal(inside("grep x *"), false, "grep x * with a file named -R");

      for (const command of ["sort --files0-from=list", "wc --files0=list", "du --files0-from=list", "file -f list", "find -files0-from list"])
        assert.equal(inside(command), false, command);
    } finally {
      dir.cleanup();
    }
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
        'cat "`echo /etc`/passwd"',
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
