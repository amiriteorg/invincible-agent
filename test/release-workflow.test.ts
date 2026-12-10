/**
 * The release workflow (.github/workflows/release.yml), read from the file itself. It publishes to npm by trusted
 * publishing, so it holds the right to publish: it may ask for no permission beyond reading the repository and an OIDC
 * token, run no action that isn't pinned by commit, and publish only a tag that is "v" + package.json's version, on a
 * commit on main. Read without a YAML library: by indentation, which the file keeps plain.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ROOT, tempDir } from "./helpers/run.ts";

const WORKFLOW = join(ROOT, ".github", "workflows", "release.yml");
const raw = (): string[] => readFileSync(WORKFLOW, "utf8").split("\n");
/** The lines without comments: a whole line's, or one after a space ("uses: …@<sha> # v7.0.1"). */
const lines = (): string[] => raw().map((l) => l.replace(/(^|\s)#.*$/, "").trimEnd());
const indent = (l: string): number => l.length - l.trimStart().length;

/** The lines under line i that are indented deeper than it, blank ones left out. */
function block(ls: readonly string[], i: number): string[] {
  const out: string[] = [];
  for (let j = i + 1; j < ls.length; j++) {
    const l = ls[j]!;
    if (!l.trim()) continue;
    if (indent(l) <= indent(ls[i]!)) break;
    out.push(l);
  }
  return out;
}

/** The job's steps, each as its own lines (comments kept, for run scripts). */
function steps(ls: readonly string[]): string[][] {
  const at = ls.findIndex((l) => /^\s*steps:\s*$/.test(l));
  assert.ok(at >= 0, "a steps list");
  const body = block(ls, at);
  const item = indent(body[0]!);
  const out: string[][] = [];
  for (const l of body) {
    if (indent(l) === item && /^\s*- /.test(l)) out.push([l]);
    else out.at(-1)?.push(l);
  }
  return out;
}

/** A step's `run: |` script, its indentation taken off. */
function script(step: readonly string[]): string | undefined {
  const at = step.findIndex((l) => /^\s*(?:- )?run:\s*\|\s*$/.test(l));
  if (at < 0) return undefined;
  const body = block(step, at);
  const pad = Math.min(...body.map(indent));
  return `${body.map((l) => l.slice(pad)).join("\n")}\n`;
}

describe("the release workflow", () => {
  it("asks for contents: read and id-token: write, and no other permission", () => {
    const ls = lines();
    const at = ls.flatMap((l, i) => (/^\s*permissions:/.test(l) ? [i] : []));
    assert.ok(
      at.some((i) => indent(ls[i]!) === 0),
      "a top-level permissions block: without one, the token has the repository's default permissions",
    );
    const granted = new Set<string>();
    for (const i of at) {
      const inline = ls[i]!.replace(/^\s*permissions:\s*/, "");
      // write-all and read-all are permissions too; a flow mapping ({ … }) is read like a block.
      if (inline && !inline.startsWith("{")) granted.add(inline);
      const entries = inline ? inline.replace(/^\{|\}$/g, "").split(",") : block(ls, i);
      for (const e of entries.map((x) => x.trim()).filter(Boolean)) granted.add(e.replace(/\s*:\s*/, ": "));
    }
    assert.deepEqual([...granted].sort(), ["contents: read", "id-token: write"]);
  });

  it("pins every action by a full commit hash", () => {
    const uses = lines().flatMap((l) => {
      const m = /^\s*(?:- )?uses:\s*(\S+)/.exec(l);
      return m ? [m[1]!.replace(/^["']|["']$/g, "")] : [];
    });
    assert.ok(uses.length >= 2, `${uses.length} actions found`);
    // owner/repo[/path]@<40 hex>: not a tag or a branch, which can be moved, nor a local or docker action.
    assert.deepEqual(
      uses.filter((u) => !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(u)),
      [],
    );
  });

  it("runs only on a pushed version tag, in the npm environment, keeping no git credentials", () => {
    const ls = lines();
    const on = ls.findIndex((l) => /^on:\s*$/.test(l));
    assert.ok(on >= 0, "a top-level on:");
    assert.deepEqual(
      block(ls, on).map((l) => l.trim()),
      ["push:", 'tags: ["v*.*.*"]'],
    );
    assert.ok(
      ls.some((l) => /^\s+environment:\s*npm$/.test(l)),
      "the job runs in the environment npm",
    );
    const checkout = steps(lines()).find((s) => s.some((l) => /uses:\s*actions\/checkout@/.test(l)));
    assert.ok(
      checkout?.some((l) => /^\s*persist-credentials:\s*false$/.test(l)),
      "checkout keeps no credentials",
    );
  });

  it("publishes only a tag that is v + package.json's version, on a commit on main, checked before it publishes", () => {
    const all = steps(raw());
    const check = all.findIndex((s) => s.some((l) => /^\s*TAG:\s*\$\{\{\s*github\.ref_name\s*\}\}\s*$/.test(l)));
    const publish = all.findIndex((s) => s.some((l) => /^\s*(?:- )?run:\s*npm publish --provenance --access public$/.test(l)));
    assert.ok(check >= 0, "a step given the pushed tag's name as TAG, that checks it");
    assert.ok(publish >= 0, "a step that runs npm publish --provenance --access public");
    assert.ok(check < publish, "the check comes before the publish");
    const text = script(all[check]!);
    assert.ok(text, "the check is a run: | script");

    // The check, run as Actions runs it, in a repository of its own whose package.json is at 1.2.3.
    const dir = tempDir("release-check-");
    try {
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(dir.path, "none"),
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      };
      const repo = join(dir.path, "repo");
      const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" });
      execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
      writeFileSync(join(repo, "package.json"), `${JSON.stringify({ name: "pkg", version: "1.2.3" })}\n`);
      git("add", "package.json");
      git("commit", "-q", "-m", "release 1.2.3");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      writeFileSync(join(dir.path, "check.sh"), text!);
      const run = (tag: string) =>
        spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", join(dir.path, "check.sh")], { cwd: repo, env: { ...env, TAG: tag }, encoding: "utf8" });

      assert.equal(run("v1.2.3").status, 0, "v + the version, on main: it publishes");
      for (const tag of ["v1.2.4", "1.2.3", "v1.2.3-rc.1", "v1.2.30"]) {
        const r = run(tag);
        assert.notEqual(r.status, 0, `${tag} against 1.2.3 is refused`);
        assert.match(r.stderr, /1\.2\.3/, `and says why: ${r.stderr}`);
      }
      // The same version, tagged on a commit main doesn't hold.
      git("checkout", "-q", "-b", "elsewhere");
      git("commit", "-q", "--allow-empty", "-m", "not on main");
      const off = run("v1.2.3");
      assert.notEqual(off.status, 0, "a commit not on main is refused");
      assert.match(off.stderr, /main/, `and says why: ${off.stderr}`);
    } finally {
      dir.cleanup();
    }
  });

  it("makes an SBOM of what it publishes and keeps it with the run, failing if there is none", () => {
    const all = steps(lines());
    const publish = all.findIndex((s) => s.some((l) => /^\s*(?:- )?run:\s*npm publish --provenance --access public$/.test(l)));
    // The runtime dependencies as package-lock.json pins them, in CycloneDX, written to a file.
    const sbom = all.findIndex((s) => s.some((l) => /^\s*(?:- )?run:\s*npm sbom\b/.test(l)));
    assert.ok(sbom >= 0, "a step runs npm sbom");
    const command = all[sbom]!.find((l) => /npm sbom/.test(l))!;
    for (const flag of ["--package-lock-only", "--omit dev", "--sbom-format cyclonedx"]) assert.ok(command.includes(flag), `npm sbom ${flag}`);
    const file = /> *(\S+)\s*$/.exec(command)?.[1];
    assert.ok(file, `npm sbom writes a file: ${command}`);
    // That file, kept with the run, and the step fails if it isn't there.
    const upload = all.findIndex((s) => s.some((l) => /uses:\s*actions\/upload-artifact@/.test(l)));
    assert.ok(upload >= 0, "an upload-artifact step");
    const withs = all[upload]!.map((l) => l.trim());
    assert.ok(withs.includes(`path: ${file}`), `it uploads ${file}: ${withs.join(" | ")}`);
    assert.ok(withs.includes("if-no-files-found: error"), "a missing SBOM fails the step");
    assert.ok(publish >= 0 && publish < sbom && sbom < upload, "after the publish, the SBOM, then its upload");
  });
});
