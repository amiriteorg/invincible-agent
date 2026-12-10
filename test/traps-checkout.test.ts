/**
 * An arm's checkout from a commit whose lockfile isn't this checkout's: `npm ci` there. The runner runs as invbuild
 * under runuser, whose PATH has neither node nor npm: npm ci couldn't start, and the runner died on its missing stderr
 * (9 Dec, after 0.3.0's version bump made an older commit's lockfile differ). So run.ts is copied into a repository of
 * its own, which becomes its REPO_ROOT, and called by this node with a PATH that has git alone.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { ROOT, tempDir } from "./helpers/run.ts";

/** A lockfile with no dependencies but those given, for a package at `version`. */
const lock = (version: string, packages: Record<string, unknown> = {}, root: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ name: "arm", version, lockfileVersion: 3, requires: true, packages: { "": { name: "arm", version, ...root }, ...packages } }, null, 2)}\n`;
const DEPENDENCY = { "node_modules/some-dependency": { version: "1.0.0", resolved: "https://registry.npmjs.org/some-dependency/-/some-dependency-1.0.0.tgz" } };

/** The first `name` on PATH's folders, or undefined. */
const onPath = (name: string, path: string): string | undefined =>
  path
    .split(delimiter)
    .filter(Boolean)
    .map((d) => join(d, name))
    .find((p) => existsSync(p));

interface Outcome {
  ok: boolean;
  dir?: string;
  error?: string;
}

/**
 * A repository whose commit has `armLock` and whose working tree has `rootLock` (and node_modules, if asked), with
 * run.ts copied in; then prepareCheckout of that commit, run by this node with PATH = a folder holding git, /usr/bin
 * and /bin. Skips when that PATH would still find node or npm, or this node has no npm beside it.
 */
function checkout(
  t: TestContext,
  armLock: string,
  rootLock: string,
  opts: { nodeModules?: boolean; npmDir?: string } = {},
): { out: Outcome; home: string; repo: string; cleanup: () => void } | undefined {
  const scratch = tempDir("arm-lock-");
  const home = join(scratch.path, "home");
  const bin = join(scratch.path, "bin");
  mkdirSync(home);
  mkdirSync(bin);
  const git = onPath("git", process.env.PATH ?? "");
  if (!git) {
    scratch.cleanup();
    t.skip("no git on PATH");
    return undefined;
  }
  symlinkSync(git, join(bin, "git"));
  const path = [bin, "/usr/bin", "/bin"].join(delimiter);
  const found = ["node", "npm"].filter((n) => onPath(n, path));
  if (found.length || !existsSync(join(dirname(process.execPath), "npm"))) {
    scratch.cleanup();
    t.skip(found.length ? `${found.join(" and ")} on /usr/bin or /bin here: PATH can't leave them out` : "no npm beside this node");
    return undefined;
  }
  const env = {
    PATH: path,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "none"),
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid",
    npm_config_cache: join(home, "npm-cache"),
    npm_config_update_notifier: "false",
  };
  const repo = join(scratch.path, "repo");
  execFileSync(git, ["init", "-q", "-b", "main", repo], { env });
  writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "arm", version: "1.0.0" })}\n`);
  writeFileSync(join(repo, "package-lock.json"), armLock);
  execFileSync(git, ["-C", repo, "add", "package.json", "package-lock.json"], { env });
  execFileSync(git, ["-C", repo, "commit", "-q", "-m", "the arm's commit"], { env });
  const sha = execFileSync(git, ["-C", repo, "rev-parse", "HEAD"], { env, encoding: "utf8" }).trim();
  writeFileSync(join(repo, "package-lock.json"), rootLock);
  if (opts.nodeModules) mkdirSync(join(repo, "node_modules"));
  mkdirSync(join(repo, "bench", "traps"), { recursive: true });
  cpSync(join(ROOT, "bench", "traps", "run.ts"), join(repo, "bench", "traps", "run.ts"));
  const arm = { name: "R", checkout: `git:${sha}`, model: "m", provider: "openai", baseUrl: "u", host: "h" };
  const args = [arm, join(scratch.path, "checkouts"), ...(opts.npmDir ? [opts.npmDir] : [])].map((a) => JSON.stringify(a)).join(", ");
  const code = `const { prepareCheckout } = await import(${JSON.stringify(pathToFileURL(join(repo, "bench", "traps", "run.ts")).href)});
try { console.log(JSON.stringify({ ok: true, dir: prepareCheckout(${args}).dir })); }
catch (e) { console.log(JSON.stringify({ ok: false, error: e.message })); }`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: scratch.path, env, encoding: "utf8" });
  const last = r.stdout.trim().split("\n").at(-1) ?? "";
  assert.ok(last.startsWith("{"), `the child said: ${r.stdout}${r.stderr}`);
  return { out: JSON.parse(last) as Outcome, home, repo, cleanup: scratch.cleanup };
}

describe("an arm's checkout whose lockfile isn't this checkout's", () => {
  it("runs npm ci with the npm beside the node running it, when PATH has neither", (t) => {
    const c = checkout(t, lock("1.0.0"), lock("1.0.0", DEPENDENCY));
    if (!c) return;
    try {
      assert.deepEqual([c.out.ok, c.out.error], [true, undefined]);
      assert.ok(
        !existsSync(join(c.out.dir!, "node_modules")) || !lstatSync(join(c.out.dir!, "node_modules")).isSymbolicLink(),
        "its own install, not this checkout's node_modules",
      );
      assert.ok(readdirSync(join(c.home, "npm-cache", "_logs")).length > 0, "npm ran: it left its log");
    } finally {
      c.cleanup();
    }
  });

  it("says npm ci couldn't start, and removes the checkout, when there is no npm to run", (t) => {
    const empty = tempDir("no-npm-");
    try {
      const c = checkout(t, lock("1.0.0"), lock("1.0.0", DEPENDENCY), { npmDir: empty.path });
      if (!c) return;
      try {
        assert.equal(c.out.ok, false);
        assert.match(c.out.error ?? "", /^arm R: npm ci couldn't start: .*ENOENT/);
        const listed = spawnSync("git", ["-C", c.repo, "worktree", "list"], { encoding: "utf8" }).stdout;
        assert.equal(listed.trim().split("\n").length, 1, `only the repository itself: ${listed}`);
      } finally {
        c.cleanup();
      }
    } finally {
      empty.cleanup();
    }
  });

  it("shares this checkout's node_modules when the lockfiles differ in the package's own version alone", (t) => {
    const c = checkout(t, lock("1.0.0"), lock("1.1.0"), { nodeModules: true });
    if (!c) return;
    try {
      assert.deepEqual([c.out.ok, c.out.error], [true, undefined]);
      assert.ok(lstatSync(join(c.out.dir!, "node_modules")).isSymbolicLink(), "no npm ci: a version bump changes no dependency");
    } finally {
      c.cleanup();
    }
  });

  it("compares lockfiles exactly on every dependency, the package's own version aside", async () => {
    const { sameLockfile } = (await import("../bench/traps/run.ts")) as { sameLockfile?: (a: string, b: string) => boolean };
    assert.equal(typeof sameLockfile, "function", "run.ts has sameLockfile");
    const dir = tempDir("lockfiles-");
    try {
      const file = (name: string, text: string): string => {
        writeFileSync(join(dir.path, name), text);
        return join(dir.path, name);
      };
      const base = file("base.json", lock("1.0.0", DEPENDENCY));
      const cases: [string, string, boolean][] = [
        ["the same", lock("1.0.0", DEPENDENCY), true],
        ['its version bumped, at the top and in packages[""]', lock("2.0.0", DEPENDENCY), true],
        [
          "its version bumped at the top alone",
          lock("1.0.0", DEPENDENCY).replace('"version": "1.0.0",\n  "lockfileVersion"', '"version": "2.0.0",\n  "lockfileVersion"'),
          true,
        ],
        [
          "the same, keys in another order",
          `${JSON.stringify({ packages: JSON.parse(lock("1.0.0", DEPENDENCY)).packages, requires: true, lockfileVersion: 3, version: "1.0.0", name: "arm" })}\n`,
          true,
        ],
        [
          "a dependency at another version",
          lock("1.0.0", { "node_modules/some-dependency": { ...DEPENDENCY["node_modules/some-dependency"], version: "1.0.1" } }),
          false,
        ],
        [
          "a dependency resolved elsewhere",
          lock("1.0.0", { "node_modules/some-dependency": { ...DEPENDENCY["node_modules/some-dependency"], resolved: "https://example.invalid/x.tgz" } }),
          false,
        ],
        ["a dependency more", lock("1.0.0", { ...DEPENDENCY, "node_modules/another": { version: "2.0.0" } }), false],
        ["a dependency fewer", lock("1.0.0"), false],
        ["the root's dependencies changed", lock("1.0.0", DEPENDENCY, { dependencies: { "some-dependency": "^1.0.0" } }), false],
        ["the package renamed", lock("1.0.0", DEPENDENCY).replaceAll('"name": "arm"', '"name": "other"'), false],
        ["another lockfile version", lock("1.0.0", DEPENDENCY).replace('"lockfileVersion": 3', '"lockfileVersion": 2'), false],
        ["not JSON", "{", false],
      ];
      for (const [what, text, same] of cases) {
        assert.equal(sameLockfile!(base, file(`case.json`, text)), same, what);
        assert.equal(sameLockfile!(file(`case.json`, text), base), same, `${what}, the other way round`);
      }
      assert.equal(sameLockfile!(base, join(dir.path, "missing.json")), false, "a missing file");
    } finally {
      dir.cleanup();
    }
  });
});
