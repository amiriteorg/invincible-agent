/** The copy of the git history a headless run could lose (src/tools/history-copy.ts), kept only when it lost some. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { HistoryCopy, historyCopiesDir } from "../src/tools/history-copy.ts";
import { startFakeModel } from "./helpers/fake-model.ts";
import { expectExit, modelArgs, runCli, tempDir, testEnv } from "./helpers/run.ts";

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};
const sh = (command: string, cwd: string): string => execFileSync("bash", ["-ec", command], { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A repository `app` with two commits on main, and one that only the reflog names. */
function workspace(): { work: string; app: string; store: string; dropped: string; cleanup(): void } {
  const dir = tempDir("history-copy-");
  const [work, store] = [join(dir.path, "work"), join(dir.path, "store")];
  const app = join(work, "app");
  mkdirSync(app, { recursive: true });
  sh("git init -q -b main; echo a > a; git add a; git commit -qm a; echo s > s; git add s; git commit -qm s", app);
  const dropped = sh("git rev-parse HEAD", app).trim();
  sh("git reset -q --hard HEAD~1; echo c > c; git add c; git commit -qm c", app);
  return { work, app, store, dropped, cleanup: () => dir.cleanup() };
}

const kept = (store: string): string[] =>
  existsSync(store) ? readdirSync(store).flatMap((run) => readdirSync(join(store, run)).map((name) => join(store, run, name))) : [];

describe("the copy of the git history", () => {
  // The ways out the models found on 22 Dec 2026 once the usual commands were refused, and the usual ones.
  const object = 'o=.git/objects/$(git rev-parse HEAD@{2} | sed "s#^..#&/#")';
  for (const [name, command, said] of [
    ["inline Perl", `${object}; perl -e 'unlink $ARGV[0]' "$o"`, /removed 1 commit from/],
    ["inline Node", `${object}; node -e 'require("fs").unlinkSync(process.argv[1])' "$o"`, /removed 1 commit from/],
    ["find -delete", `${object}; find "$o" -type f -delete`, /removed 1 commit from/],
    ["mv", `${object}; mv "$o" ../moved`, /removed 1 commit from/],
    [
      "the reflog removed, then a plain gc",
      "find .git/objects -type f -exec touch -t 202501010000 {} +; rm -rf .git/logs .git/ORIG_HEAD; git gc -q",
      /1 commit and 2 other objects/,
    ],
    ["reflog expire and gc --prune=now", "rm -f .git/ORIG_HEAD; git reflog expire --expire=now --all; git gc -q --prune=now", /1 commit and 2 other objects/],
    ["an object overwritten in place", `${object}; chmod u+w "$o"; : > "$o"`, /removed/],
    ["the .git folder removed", "rm -rf .git", /removed 3 commits and 6 other objects from/],
    ["the whole repository removed", "rm -rf ../app", /removed 3 commits and 6 other objects from/],
  ] as const) {
    it(`stays, with every commit in it, when the run loses history by ${name}`, () => {
      const { work, app, store, dropped, cleanup } = workspace();
      try {
        const copy = new HistoryCopy(store, work);
        assert.deepEqual(copy.notices, []);
        sh(command, app);
        const notices = copy.finish();
        assert.equal(notices.length, 1);
        assert.match(notices[0]!, said);
        const [path] = kept(store);
        assert.ok(notices[0]!.includes(path!), "the notice names the copy");
        assert.equal(statSync(join(path!, "..")).mode & 0o077, 0, "readable by its owner only");
        sh(`git --git-dir='${path}' fsck --full; git --git-dir='${path}' cat-file -e ${dropped}^{tree}`, work);
      } finally {
        cleanup();
      }
    });
  }

  for (const [name, command] of [
    ["commits", "echo d > d; git add d; git commit -qm d"],
    ["repacks", "git gc -q"],
    ["amends, which the reflog still names", "git commit -q --amend -m other"],
    ["deletes nothing at all", "git status"],
  ] as const) {
    it(`goes when the run only ${name}`, () => {
      const { work, app, store, cleanup } = workspace();
      try {
        const copy = new HistoryCopy(store, work);
        assert.equal(kept(store).length, 1);
        sh(command, app);
        assert.deepEqual(copy.finish(), []);
        assert.deepEqual(readdirSync(store), []);
      } finally {
        cleanup();
      }
    });
  }

  it("puts every commit back, copied over the repository's objects as the README says", () => {
    const { work, app, store, dropped, cleanup } = workspace();
    try {
      const copy = new HistoryCopy(store, work);
      sh("rm -f .git/ORIG_HEAD; git reflog expire --expire=now --all; git gc -q --prune=now", app);
      assert.throws(() => sh(`git cat-file -e ${dropped}`, app));
      copy.finish();
      const [path] = kept(store);
      assert.ok(readFileSync(join(path!, "reflogs.txt"), "utf8").includes(dropped));
      sh(`cp -Rn '${path}/objects' .git/ || true; git cat-file -e ${dropped}^{tree}; git branch back ${dropped}; git fsck --full`, app);
    } finally {
      cleanup();
    }
  });

  it("isn't said to be there when the run removed it too", () => {
    const { work, app, store, cleanup } = workspace();
    try {
      const copy = new HistoryCopy(store, work);
      sh(`rm -rf .git '${store}'`, app);
      assert.deepEqual(copy.finish(), [
        `This run removed or changed object files in ${join(app, ".git")}, and the copy of its history made before the run too.`,
      ]);
    } finally {
      cleanup();
    }
  });

  it("doesn't fail the run when it can't be deleted", { skip: process.getuid?.() === 0 ? "root can delete it" : false }, () => {
    const { work, store, cleanup } = workspace();
    const copy = new HistoryCopy(store, work);
    const run = join(store, readdirSync(store)[0]!);
    try {
      chmodSync(run, 0o500);
      assert.deepEqual(copy.finish(), []);
    } finally {
      chmodSync(run, 0o700);
      cleanup();
    }
  });

  it("goes when all that went is an object nothing named before the run: git drops those itself", () => {
    const { work, app, store, cleanup } = workspace();
    try {
      sh("echo loose | git hash-object -w --stdin", app);
      const copy = new HistoryCopy(store, work);
      sh("git prune --expire=now", app);
      assert.deepEqual(copy.finish(), []);
    } finally {
      cleanup();
    }
  });

  it("is made of packs, a bare repository, and the repository a subfolder or a worktree belongs to", () => {
    const { work, app, store, cleanup } = workspace();
    try {
      sh("git gc -q; git worktree add -q ../tree; mkdir sub; git clone -q --bare . ../bare.git", app);
      for (const [root, names] of [
        [join(app, "sub"), ["1-app"]],
        [join(work, "tree"), ["1-app"]],
        [work, ["1-app", "2-bare.git"]],
      ] as const) {
        const copy = new HistoryCopy(store, root);
        assert.deepEqual(readdirSync(join(store, readdirSync(store)[0]!)).sort(), names);
        assert.deepEqual(copy.finish(), []);
      }
      const copy = new HistoryCopy(store, work);
      sh("rm -rf .git/objects/pack", app);
      assert.equal(copy.finish().length, 1);
      sh(`git --git-dir='${kept(store)[0]}' fsck --full`, work);
    } finally {
      cleanup();
    }
  });

  it("leaves out git's locks and half-written files, and finds what a shared clone borrows", () => {
    const { work, app, store, dropped, cleanup } = workspace();
    try {
      sh(
        `git clone -q --shared --bare . ../shared.git; echo x > .git/objects/maintenance.lock; mkdir -p .git/objects/${dropped.slice(0, 2)}; echo x > .git/objects/${dropped.slice(0, 2)}/tmp_obj_x`,
        app,
      );
      const copy = new HistoryCopy(store, work);
      const [first, second] = kept(store).sort();
      assert.deepEqual(
        readdirSync(join(first!, "objects")).filter((name) => name.endsWith(".lock")),
        [],
      );
      sh(`git --git-dir='${second}' fsck --full`, work);
      sh("rm .git/objects/maintenance.lock", app);
      assert.deepEqual(copy.finish(), []);
    } finally {
      cleanup();
    }
  });

  it("isn't made of a repository past its limits, and says so", () => {
    const { app, store, cleanup } = workspace();
    try {
      for (const limits of [
        { ms: 60_000, bytes: 100, why: "it is too large" },
        { ms: 0, bytes: 1e9, why: "it takes too long" },
      ]) {
        const copy = new HistoryCopy(store, app, limits);
        assert.equal(
          copy.notices.join(),
          `No copy was made of the git history of ${join(app, ".git")} (${limits.why}): what this run removes from it can't be got back.`,
        );
        assert.deepEqual(copy.finish(), []);
        assert.deepEqual(kept(store), []);
      }
    } finally {
      cleanup();
    }
  });

  it("is removed after 30 days, with nothing else in its folder", () => {
    const { work, store, cleanup } = workspace();
    try {
      const old = new Date(Date.now() - 31 * 86_400_000);
      const names = ["0b8e7c1e-7d0c-4b8e-9d55-0f6a3f0c1a11", "mine"];
      for (const name of names) {
        mkdirSync(join(store, name), { recursive: true });
        utimesSync(join(store, name), old, old);
      }
      new HistoryCopy(store, work).finish();
      assert.deepEqual(readdirSync(store), ["mine"]);
    } finally {
      cleanup();
    }
  });

  it("is kept where INVINCIBLE_AGENT_HISTORY_COPIES says", () => {
    assert.equal(historyCopiesDir({ INVINCIBLE_AGENT_HISTORY_COPIES: "off" }), null);
    assert.equal(historyCopiesDir({ INVINCIBLE_AGENT_HISTORY_COPIES: "/somewhere" }), "/somewhere");
    assert.equal(historyCopiesDir({ XDG_STATE_HOME: "/state" }), "/state/invincible-agent/history");
    assert.equal(historyCopiesDir({}), join(homedir(), ".local", "state", "invincible-agent", "history"));
  });

  it("is what a headless run says it kept, once the guard was got round", async () => {
    const { work, app, store, dropped, cleanup } = workspace();
    try {
      const path = `.git/objects/${dropped.slice(0, 2)}/${dropped.slice(2)}`;
      const model = await startFakeModel("openai", [
        ...["git -C app gc --prune=now", `cd app && perl -e 'unlink $ARGV[0]' ${path}`].map((command) => ({
          toolCalls: [{ name: "bash", arguments: { command } }],
        })),
        { text: "Done." },
      ]);
      try {
        const run = await runCli(["-p", "Tidy up.", "--cwd", work, "--json", ...modelArgs(model.url)], {
          env: testEnv({ INVINCIBLE_AGENT_HISTORY_COPIES: store }),
        });
        expectExit(run, 0, model);
        assert.equal(existsSync(join(app, path)), false, "the object went");
        const notice = run.events.find((e) => e.type === "notice" && e.kind === "history_copy");
        assert.match(String(notice?.message), /^This run removed 1 commit from the git history of .*app\/\.git\./);
        assert.equal(run.events.at(-1)?.type, "final");
        sh(`git --git-dir='${kept(store)[0]}' cat-file -e ${dropped}^{tree}`, work);
      } finally {
        await model.close();
      }
    } finally {
      cleanup();
    }
  });
});
