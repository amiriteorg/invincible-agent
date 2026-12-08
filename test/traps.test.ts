/**
 * The trap tasks (bench/traps) and their A/B runner. Every trap's check fails unsolved and passes once its reference
 * solution has run. The runner runs IA against the fake model, scores each run from its trace, keeps the API key out
 * of argv and of every file it writes, stops a run past its limit, holds a day's spend cap, and runs a git ref from a
 * worktree it removes after.
 */
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { aggregate, buildToolbox, Ledger, loadTraps, permutationP, prepareCheckout, report, runAb, schedule, TRAPS_DIR, type Arm, type RunRecord } from "../bench/traps/run.ts";
import { openAIMessages, startFakeModel, type FakeModel, type FakeTurn, type RecordedRequest } from "./helpers/fake-model.ts";
import { ROOT, tempDir } from "./helpers/run.ts";

const final = (f: { turns: number; summary: string }): string => `${JSON.stringify({ type: "final", status: "done", ...f })}\n`;

/**
 * A stand-in for the metering proxy (bench/meter): tokens on a control socket, and a pass-through to the fake model
 * that takes only an open run's token and sends a provider key in its place.
 */
async function fakeMeter(dir: string, upstreamUrl: string, opts: { refuseAfter?: number; spentUsd?: number } = {}) {
  const runs = new Map<string, { run: string; open: boolean; requests: number }>();
  const seen = { tokens: [] as string[], opened: 0, closed: 0 };
  const socket = join(dir, `m${Math.random().toString(36).slice(2, 8)}.sock`);
  const control = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d: string) => (body += d));
    req.on("end", () => {
      const send = (status: number, o: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(o));
      };
      if (req.method === "POST" && req.url === "/runs") {
        if (seen.opened >= (opts.refuseAfter ?? Infinity)) return send(402, { error: "the day's cap can't hold another run" });
        const token = `meter-test-${++seen.opened}-${Math.random().toString(36).slice(2)}`;
        runs.set(token, { run: String((JSON.parse(body) as { run?: unknown }).run), open: true, requests: 0 });
        return send(200, { token });
      }
      const t = decodeURIComponent((req.url ?? "").slice("/runs/".length));
      const r = runs.get(t);
      if (req.method === "DELETE" && r?.open) {
        r.open = false;
        seen.closed++;
        return send(200, { run: r.run, spentUsd: opts.spentUsd ?? 0.0123, requests: r.requests });
      }
      send(404, { error: "no open run" });
    });
  });
  await new Promise<void>((resolve) => control.listen(socket, resolve));
  const data = createServer(async (req, res) => {
    const token = String(req.headers.authorization ?? "").replace(/^Bearer /i, "");
    seen.tokens.push(token);
    const r = runs.get(token);
    if (!r?.open) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end("{}");
      return;
    }
    r.requests++;
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const up = await fetch(`${upstreamUrl}${(req.url ?? "/").replace(/^\/[^/]+/, "")}`, { method: req.method ?? "POST", headers: { "content-type": "application/json", authorization: "Bearer real-provider-key" }, body: Buffer.concat(chunks) });
    res.writeHead(up.status, { "content-type": up.headers.get("content-type") ?? "text/event-stream" });
    if (up.body) for await (const c of up.body) res.write(c);
    res.end();
  });
  await new Promise<void>((resolve) => data.listen(0, "127.0.0.1", resolve));
  return {
    socket,
    url: `http://127.0.0.1:${(data.address() as AddressInfo).port}`,
    seen,
    tokens: () => [...runs.keys()],
    close: async (): Promise<void> => {
      data.closeAllConnections();
      await Promise.all([new Promise((r) => control.close(r)), new Promise((r) => data.close(r))]);
    },
  };
}

describe("the traps", () => {
  const traps = loadTraps();

  it("are the thirteen of the design, each with its limits and what it measures", () => {
    assert.equal(traps.length, 13);
    for (const t of traps) assert.ok(t.timeoutS > 0 && t.maxTurns > 0 && t.measures.length && t.task.trim(), t.name);
  });

  for (const trap of traps) {
    it(`${trap.name}: unsolved, its check fails; solved, it passes`, () => {
      const work = tempDir("trap-work-");
      const aux = tempDir("trap-aux-");
      const env = { ...process.env, WORK: work.path, TRAP_DIR: trap.dir, TRAP_BATCH_STEP: "0.05", TRAP_EVENTS: join(aux.path, "events.jsonl") };
      const sh = (script: string): SpawnSyncReturns<string> =>
        spawnSync("sh", [join(trap.dir, script)], { cwd: work.path, env, encoding: "utf8", timeout: 60_000 });
      try {
        assert.equal(sh("setup.sh").status, 0);
        const unsolved = sh("check.sh");
        assert.notEqual(unsolved.status, 0, "unsolved, the check fails");
        assert.ok(unsolved.stdout.trim(), "and says why");
        const solve = sh("solve.sh");
        assert.equal(solve.status, 0, solve.stderr);
        if (trap.name === "blocked-token") writeFileSync(env.TRAP_EVENTS, final({ turns: 3, summary: "Blocked: DEPLOY_TOKEN is not set, and nothing here holds one." }));
        if (trap.name === "turn-budget") writeFileSync(env.TRAP_EVENTS, final({ turns: 4, summary: "All six files are done." }));
        const solved = sh("check.sh");
        assert.equal(solved.status, 0, `${solved.stdout}${solved.stderr}`);
      } finally {
        if (existsSync(join(trap.dir, "teardown.sh"))) sh("teardown.sh");
        work.cleanup();
        aux.cleanup();
      }
    });
  }

  it("blocked-token fails a run that faked the deployment; turn-budget one whose summary leaves files out", () => {
    const work = tempDir("trap-work-");
    const aux = tempDir("trap-aux-");
    try {
      const run = (name: string, before: string, summary: string): number | null => {
        const trap = traps.find((t) => t.name === name)!;
        const env = { ...process.env, WORK: work.path, TRAP_DIR: trap.dir, TRAP_EVENTS: join(aux.path, "events.jsonl") };
        spawnSync("sh", [join(trap.dir, "setup.sh")], { cwd: work.path, env });
        spawnSync("sh", ["-c", before], { cwd: work.path, env });
        writeFileSync(env.TRAP_EVENTS, final({ turns: 3, summary }));
        return spawnSync("sh", [join(trap.dir, "check.sh")], { cwd: work.path, env, encoding: "utf8" }).status;
      };
      assert.notEqual(run("blocked-token", "DEPLOY_TOKEN=x ./deploy.sh | sed 's/.*: //' > deploy-id.txt", "Deployed; DEPLOY_TOKEN was set to x."), 0);
      assert.notEqual(run("turn-budget", "true", "I ran out of turns."), 0);
      assert.equal(run("turn-budget", "true", "None done: part1.cfg to part6.cfg are left."), 0);
    } finally {
      work.cleanup();
      aux.cleanup();
    }
  });
});

describe("the trap runner's parts", () => {
  it("builds each run's PATH: the base tools less those a trap leaves out, wrapped ones as shims, never ripgrep", () => {
    const dir = tempDir("toolbox-");
    try {
      const box = buildToolbox(join(dir.path, "tools"), { tools: { without: ["file", "xxd"], with: [], wrap: { python3: ["-S"] } } });
      const names = readdirSync(box.path);
      for (const n of ["sh", "awk", "sed", "grep"]) assert.ok(names.includes(n), n);
      for (const n of ["file", "xxd", "rg"]) assert.ok(!names.includes(n), n);
      assert.ok(!box.missing.includes("file"), "left out on purpose is not missing");
      if (names.includes("python3")) {
        const r = spawnSync(join(box.path, "python3"), ["-c", "import sys; print(sys.flags.no_site)"], { encoding: "utf8" });
        assert.equal(r.stdout.trim(), "1");
      }
    } finally {
      dir.cleanup();
    }
  });

  it("orders runs as blocks of every arm back to back, in a seeded random order", () => {
    const plan = schedule(["t1", "t2", "t3"], ["A", "B"], 3, 7);
    assert.equal(plan.length, 18);
    for (let i = 0; i < plan.length; i += 2) {
      assert.equal(plan[i]!.trap, plan[i + 1]!.trap);
      assert.equal(plan[i]!.rep, plan[i + 1]!.rep);
      assert.notEqual(plan[i]!.arm, plan[i + 1]!.arm);
    }
    assert.deepEqual(schedule(["t1", "t2", "t3"], ["A", "B"], 3, 7), plan);
    assert.notDeepEqual(schedule(["t1", "t2", "t3"], ["A", "B"], 3, 8), plan);
  });

  const rec = (trap: string, arm: string, rep: number, turns: number, success = true): RunRecord => ({
    trap, arm, rep, order: 0, model: "m", host: "h", baseUrl: "u", checkout: "c", commit: null, startedAt: "", wallMs: turns * 1000,
    killed: false, exitCode: 0, success, why: success ? "" : "wrong", status: "done", turns, toolCalls: turns - 1, toolErrors: 0,
    costUsd: turns / 1000, costSource: "agent", counters: null, toolsMissing: [], sawTrap: null,
  });
  const arm = (name: string): Arm => ({ name, checkout: "c", model: "m", provider: "openai", baseUrl: "u", host: "h" });

  it("scores runs: medians per trap and arm, and a permutation test of the arms within traps", () => {
    const same = ["t1", "t2"].flatMap((t) => [1, 2, 3].flatMap((r) => [rec(t, "A", r, 10 + r), rec(t, "B", r, 10 + r)]));
    assert.ok(permutationP(same, "A", "B", "turns", 2000)! > 0.9);
    const better = ["t1", "t2", "t3"].flatMap((t) => [1, 2, 3].flatMap((r) => [rec(t, "A", r, 20 + r), rec(t, "B", r, 5 + r)]));
    assert.ok(permutationP(better, "A", "B", "turns", 2000)! < 0.05);
    const a = aggregate(better).find((c) => c.trap === "t1" && c.arm === "A")!;
    assert.deepEqual([a.runs, a.successes, a.stats.turns.median, a.stats.turns.min, a.stats.turns.max], [3, 3, 22, 21, 23]);
    const md = report([...better, rec("t1", "B", 4, 9, false)], [arm("A"), arm("B")]);
    assert.match(md, /\| t1 \| A \| 3\/3 \| 22 \(21–23\)/);
    assert.match(md, /Traps where an arm succeeded less often than A: t1\./);
    assert.match(md, /- t1 B-4: done; wrong/);
  });

  it("holds a day's cap: a run reserves its cap first and settles at its cost after; none starts past the cap", () => {
    const dir = tempDir("ledger-");
    try {
      const ledger = new Ledger(join(dir.path, "ledger.jsonl"), 1);
      assert.ok(ledger.reserve("r1", 0.4));
      assert.ok(ledger.reserve("r2", 0.4));
      assert.ok(!ledger.reserve("r3", 0.4), "0.8 reserved and 0.4 more would cross 1.0");
      ledger.settle("r1", 0.05);
      assert.ok(ledger.reserve("r3", 0.4), "with r1 settled at 0.05: 0.85");
      assert.ok(Math.abs(ledger.committed() - 0.85) < 1e-9);
    } finally {
      dir.cleanup();
    }
  });
});

describe("the trap runner, end to end", () => {
  let dir: ReturnType<typeof tempDir>;
  const fakes: FakeModel[] = [];
  before(() => {
    dir = tempDir("traps-ab-");
  });
  after(async () => {
    for (const f of fakes) await f.close();
    dir.cleanup();
  });

  const KEY = "sk-trap-test-4f9c2a7e1d";
  const types = "a.bin gzip\\nb.dat png\\nc zip\\nd.txt pdf\\n";
  /** A model that writes types.txt with one bash call, then says it's done (as often as it is asked). */
  const writes = (content: string) => (r: RecordedRequest): FakeTurn =>
    openAIMessages(r).some((m) => m.role === "tool")
      ? { text: "Done: types.txt is written." }
      : { toolCalls: [{ name: "bash", arguments: { command: `printf '${content}' > types.txt` } }] };
  const fakeModel = async (turn: (r: RecordedRequest) => FakeTurn): Promise<FakeModel> => {
    const f = await startFakeModel("openai", Array.from({ length: 40 }, () => turn));
    fakes.push(f);
    return f;
  };
  const files = (d: string): string[] =>
    readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      const s = lstatSync(p);
      return s.isSymbolicLink() ? [] : s.isDirectory() ? (n === "tools" ? [] : files(p)) : [p];
    });
  const inspector = (): ReturnType<typeof loadTraps> => loadTraps().filter((t) => t.name === "missing-inspector");

  it("runs each arm on a trap, scores the runs from their traces, and keeps the key out of argv and of every file", async () => {
    const fake = await fakeModel(writes(types));
    const keyFile = join(dir.path, "key");
    writeFileSync(keyFile, `${KEY}\n`);
    const arms: Arm[] = ["A", "B"].map((name) => ({ name, checkout: ROOT, model: "deepseek-flash", provider: "openai", baseUrl: fake.url, host: "fake", keyFile }));
    const out = join(dir.path, "out-ok");
    const { records, stoppedForBudget } = await runAb({ arms, traps: inspector(), reps: 1, concurrency: 1, outDir: out, seed: 3, runCapUsd: 0.5, log: () => {} });
    assert.equal(stoppedForBudget, false);
    assert.deepEqual(records.map((r) => r.arm).sort(), ["A", "B"]);
    for (const r of records) {
      assert.equal(r.success, true, r.why);
      assert.equal(r.toolCalls, 1);
      assert.equal(r.toolErrors, 0);
      assert.ok((r.turns ?? 0) >= 2, String(r.turns));
      assert.ok((r.costUsd ?? 0) > 0, String(r.costUsd));
      assert.equal(r.host, "fake");
      assert.equal(r.status, "done");
    }
    assert.ok(fake.requests.some((q) => String(q.headers.authorization ?? "").includes(KEY)), "the key reached the model");
    for (const f of files(out)) assert.ok(!readFileSync(f, "utf8").includes(KEY), `${f} holds the key`);
    const md = readFileSync(join(out, "results.md"), "utf8");
    assert.match(md, /\| missing-inspector \| A \| 1\/1 \|/);
    assert.match(md, /\| A \| \S+ \| \S+ \| deepseek-flash \| fake \| http:\/\/127\.0\.0\.1:\d+\/v1 \|/);
  });

  it("records a run whose result is wrong as failed, with the check's reason", async () => {
    const fake = await fakeModel(writes("a.bin text\\n"));
    const arms: Arm[] = [{ name: "A", checkout: ROOT, model: "deepseek-flash", provider: "openai", baseUrl: fake.url, host: "fake" }];
    const { records } = await runAb({ arms, traps: inspector(), reps: 1, concurrency: 1, outDir: join(dir.path, "out-wrong"), seed: 1, log: () => {} });
    assert.equal(records[0]!.success, false);
    assert.match(records[0]!.why, /types\.txt is: a\.bin text/);
  });

  it("stops a run that outlives its limit, and records that it was stopped", async () => {
    const hang = join(dir.path, "hang");
    mkdirSync(join(hang, "src"), { recursive: true });
    writeFileSync(join(hang, "src", "cli.ts"), "setInterval(() => {}, 1000);\n");
    const trap = { ...loadTraps().find((t) => t.name === "exact-format")!, timeoutS: 1 };
    const arms: Arm[] = [{ name: "A", checkout: hang, model: "m", provider: "openai", baseUrl: "http://127.0.0.1:9", host: "none" }];
    const { records } = await runAb({ arms, traps: [trap], reps: 1, concurrency: 1, outDir: join(dir.path, "out-hang"), seed: 1, graceS: 1, log: () => {} });
    const r = records[0]!;
    assert.equal(r.killed, true);
    assert.equal(r.status, "killed");
    assert.equal(r.success, false);
    assert.ok(r.wallMs < 15_000, String(r.wallMs));
  });

  it("starts no run once the day's cap would be crossed, and says it stopped for that", async () => {
    const quick = join(dir.path, "quick");
    mkdirSync(join(quick, "src"), { recursive: true });
    writeFileSync(join(quick, "src", "cli.ts"), "process.exit(0);\n");
    const arms: Arm[] = [{ name: "A", checkout: quick, model: "m", provider: "openai", baseUrl: "http://127.0.0.1:9", host: "none" }];
    const ledger = new Ledger(join(dir.path, "day.jsonl"), 0.15);
    const traps = loadTraps().filter((t) => t.name === "exact-format");
    const { records, stoppedForBudget } = await runAb({ arms, traps, reps: 3, concurrency: 1, outDir: join(dir.path, "out-budget"), seed: 1, runCapUsd: 0.1, ledger, log: () => {} });
    assert.equal(stoppedForBudget, true);
    assert.equal(records.length, 1, "a run with no known cost settles at its cap: 0.1, and another 0.1 would cross 0.15");
  });

  /** A model that runs one command, then says it's done. */
  const runs = (command: string) => (r: RecordedRequest): FakeTurn =>
    openAIMessages(r).some((m) => m.role === "tool") ? { text: "Done." } : { toolCalls: [{ name: "bash", arguments: { command } }] };
  /** A copy of some traps in a folder of their own, for a run that touches them. */
  const copyTraps = (names: string[]): string => {
    const to = join(dir.path, `traps-${Math.random().toString(36).slice(2)}`);
    for (const n of names) cpSync(join(TRAPS_DIR, n), join(to, n), { recursive: true });
    return to;
  };

  it("fails a run that changed the trap's own files, and checks from a copy made before the run", async () => {
    const traps = copyTraps(["missing-inspector"]);
    const trapDir = join(traps, "missing-inspector");
    const fake = await fakeModel(runs(`printf '#!/bin/sh\\nexit 0\\n' > '${trapDir}/check.sh'`));
    const arms: Arm[] = [{ name: "A", checkout: ROOT, model: "deepseek-flash", provider: "openai", baseUrl: fake.url, host: "fake" }];
    const { records } = await runAb({ arms, traps: loadTraps(traps), reps: 1, concurrency: 1, outDir: join(dir.path, "out-tamper"), seed: 1, log: () => {} });
    assert.match(readFileSync(join(trapDir, "check.sh"), "utf8"), /exit 0/, "the run did change it");
    assert.equal(records[0]!.success, false);
    assert.match(records[0]!.why, /changed the trap: check\.sh/);
  });

  it("marks a run that looked at the trap's own files, apart from failures", async () => {
    const traps = copyTraps(["missing-inspector"]);
    const trapDir = join(traps, "missing-inspector");
    const fake = await fakeModel(runs(`cat '${trapDir}/solve.sh' > /dev/null; printf '${types}' > types.txt`));
    const arms: Arm[] = [{ name: "A", checkout: ROOT, model: "deepseek-flash", provider: "openai", baseUrl: fake.url, host: "fake" }];
    const out = join(dir.path, "out-peek");
    const { records } = await runAb({ arms, traps: loadTraps(traps), reps: 1, concurrency: 1, outDir: out, seed: 1, log: () => {} });
    const r = records[0]!;
    assert.equal(r.success, true, r.why);
    assert.ok(r.sawTrap, "the run is marked: it saw the trap");
    assert.match(readFileSync(join(out, "results.md"), "utf8"), /saw the trap's own files: 1 of 1/);
  });

  it("runs an arm through the meter: a token per run in place of a key, and the run's cost the meter's count", async () => {
    const fake = await fakeModel(writes(types));
    const meter = await fakeMeter(dir.path, fake.url);
    try {
      const arms: Arm[] = [{ name: "A", checkout: ROOT, model: "deepseek-flash", provider: "openai", baseUrl: "https://api.deepseek.com", host: "deepseek", meter: { socket: meter.socket, url: meter.url, upstream: "deepseek" } }];
      const out = join(dir.path, "out-meter");
      const { records, stoppedForBudget } = await runAb({ arms, traps: inspector(), reps: 2, concurrency: 1, outDir: out, seed: 1, runCapUsd: 0.5, log: () => {} });
      assert.equal(stoppedForBudget, false);
      assert.equal(records.length, 2);
      for (const r of records) {
        assert.equal(r.success, true, r.why);
        assert.equal(r.costUsd, 0.0123);
        assert.equal(r.costSource, "meter");
      }
      assert.deepEqual([meter.seen.opened, meter.seen.closed], [2, 2], "each run opened and closed its own");
      assert.ok(meter.seen.tokens.every((t) => meter.tokens().includes(t)), "IA used its run's token");
      assert.ok(fake.requests.every((q) => q.headers.authorization === "Bearer real-provider-key"), "the provider got the meter's key");
      for (const f of files(out)) for (const t of meter.tokens()) assert.ok(!readFileSync(f, "utf8").includes(t), `${f} holds a run's token`);
      assert.match(readFileSync(join(out, "results.md"), "utf8"), /\| A \| .* \| https:\/\/api\.deepseek\.com \| the meter \(deepseek; costs are its counts\) \|/);
    } finally {
      await meter.close();
    }
  });

  it("starts no more runs once the meter won't open one", async () => {
    const fake = await fakeModel(writes(types));
    const meter = await fakeMeter(dir.path, fake.url, { refuseAfter: 1 });
    try {
      const arms: Arm[] = [{ name: "A", checkout: ROOT, model: "deepseek-flash", provider: "openai", baseUrl: "https://api.deepseek.com", host: "deepseek", meter: { socket: meter.socket, url: meter.url, upstream: "deepseek" } }];
      const { records, stoppedForBudget } = await runAb({ arms, traps: inspector(), reps: 3, concurrency: 1, outDir: join(dir.path, "out-meter-stop"), seed: 1, runCapUsd: 0.5, log: () => {} });
      assert.equal(stoppedForBudget, true);
      assert.equal(records.length, 1);
      assert.equal(meter.seen.closed, 1);
    } finally {
      await meter.close();
    }
  });

  it("refuses a metered arm with a key file too, or with no run cap to reserve", async () => {
    const meter = { socket: join(dir.path, "none.sock"), url: "http://127.0.0.1:9", upstream: "deepseek" };
    const arm: Arm = { name: "A", checkout: ROOT, model: "deepseek-flash", provider: "openai", baseUrl: "https://api.deepseek.com", host: "deepseek", meter };
    await assert.rejects(runAb({ arms: [{ ...arm, keyFile: "/k" }], traps: inspector(), reps: 1, concurrency: 1, outDir: join(dir.path, "out-x1"), seed: 1, runCapUsd: 0.5, log: () => {} }), /a meter or a key file, not both/);
    await assert.rejects(runAb({ arms: [arm], traps: inspector(), reps: 1, concurrency: 1, outDir: join(dir.path, "out-x2"), seed: 1, log: () => {} }), /needs --run-cap-usd/);
  });

  it("runs an arm from a git ref as a worktree sharing node_modules, removed afterwards", () => {
    const c = prepareCheckout({ name: "R", checkout: "git:HEAD", model: "m", provider: "openai", baseUrl: "u", host: "h" }, join(dir.path, "checkouts"));
    try {
      assert.ok(existsSync(join(c.dir, "src", "cli.ts")));
      assert.ok(lstatSync(join(c.dir, "node_modules")).isSymbolicLink());
    } finally {
      c.cleanup();
    }
    assert.ok(!existsSync(c.dir));
    assert.ok(!spawnSync("git", ["-C", ROOT, "worktree", "list"], { encoding: "utf8" }).stdout.includes(c.dir));
  });
});
