/**
 * The shipped artifact, as a user gets it: `npm pack` of the build, installed with --ignore-scripts into a folder of its
 * own the way Wrangler installs it, then run from there: --version, an ACP initialize, and one headless task against the
 * local fake model. A file the CLI needs at runtime that the tarball leaves out fails it here.
 *
 * Not part of npm test, since it packs and installs (the install reaches npm's registry for the dependencies unless
 * npm's cache has them). Run it with `npm run test:packed` after `npm run build`; CI runs it in a job of its own.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { startFakeModel } from "./helpers/fake-model.ts";
import { ROOT, tempDir, testEnv } from "./helpers/run.ts";

const VERSION = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;

/** Runs the installed bin to its end: its code and output (async, so the fake model in this process can answer). */
function run(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`no end in 60 s\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("the packed artifact, installed", () => {
  const dir = tempDir("packed-");
  let bin = "";
  let packed: string[] = [];

  before(() => {
    assert.ok(existsSync(join(ROOT, "dist", "cli.js")), "dist/ is built: npm run build first");
    const out = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dir.path], { cwd: ROOT, encoding: "utf8" });
    const [info] = JSON.parse(out) as { filename: string; files: { path: string }[] }[];
    assert.ok(info, "npm pack made a tarball");
    packed = info.files.map((f) => f.path);
    const app = join(dir.path, "app");
    mkdirSync(app);
    // A package.json first, so npm installs here and not in the nearest folder above that has one.
    writeFileSync(join(app, "package.json"), `${JSON.stringify({ name: "packed-smoke", private: true })}\n`);
    execFileSync("npm", ["install", "--prefix", app, "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", join(dir.path, info.filename)], {
      cwd: app,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    bin = join(app, "node_modules", ".bin", "invincible-agent");
  });
  after(() => dir.cleanup());

  it("holds the build, the README, the license and package.json, and nothing else", () => {
    assert.ok(packed.includes("dist/cli.js"), packed.join(", "));
    assert.deepEqual(
      packed.filter((p) => !(p.startsWith("dist/") || ["README.md", "LICENSE", "package.json"].includes(p))),
      [],
    );
  });

  it("prints its version from the installed bin", () => {
    const version = spawnSync(bin, ["--version"], { encoding: "utf8", env: testEnv() });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), VERSION);
  });

  it("answers an ACP initialize", async () => {
    const child = spawn(bin, ["acp"], { env: testEnv(), stdio: ["pipe", "pipe", "pipe"] });
    // An agent that exits early leaves the write with EPIPE; the missing answer says what happened.
    child.stdin.on("error", () => {});
    let out = "";
    let err = "";
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const reply = await new Promise<{ result?: { protocolVersion?: number; agentInfo?: { name?: string; version?: string } } }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer in 30 s\nstdout: ${out}\nstderr: ${err}`)), 30_000);
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        out += d;
        const line = out.split("\n").find((l) => l.startsWith("{") && l.includes('"id":1'));
        if (line) {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        }
      });
      void exited.then((code) => reject(new Error(`the agent exited (${code}) before answering\nstdout: ${out}\nstderr: ${err}`)));
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
    });
    child.stdin.end();
    assert.equal(await exited, 0, "it ends when its stdin does");
    assert.equal(reply.result?.protocolVersion, 1);
    assert.deepEqual([reply.result?.agentInfo?.name, reply.result?.agentInfo?.version], ["invincible-agent", VERSION]);
  });

  it("runs a headless task against the fake model", async () => {
    const fake = await startFakeModel("openai", [{ text: "Done." }]);
    const work = tempDir("packed-work-");
    try {
      const args = [
        "-p",
        "Say done.",
        "--cwd",
        work.path,
        "--provider",
        "openai",
        "--base-url",
        fake.url,
        "--model",
        "deepseek-flash",
        "--api-key-env",
        "FAKE_KEY",
        "--json",
      ];
      const done = await run(bin, args, testEnv({ FAKE_KEY: "k" }));
      assert.equal(done.code, 0, done.stderr);
      const final = done.stdout
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .map((l) => JSON.parse(l) as { type: string; status?: string })
        .find((e) => e.type === "final");
      assert.equal(final?.status, "done", done.stdout);
      assert.equal(fake.requests.length, 1, "it asked the fake model");
    } finally {
      await fake.close();
      work.cleanup();
    }
  });
});
