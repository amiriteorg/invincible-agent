/**
 * The trap A/B runner. It runs Invincible-agent arms (a checkout, a model, an endpoint) on the same one-minute trap
 * tasks, several times each in an interleaved order, and scores every run from its own trace: success (the trap's
 * check), turns, tool calls, tool errors, wall time and cost. Standard library only; see README.md.
 *
 *   node bench/traps/run.ts --config arms.json [--traps a,b] [--reps 3] [--concurrency 2] [--out DIR] [--seed N]
 *        [--run-cap-usd X] [--day-cap-usd Y --ledger FILE] [--keep]
 *   node bench/traps/run.ts --report DIR
 *   node bench/traps/run.ts --list
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TRAPS_DIR = join(dirname(fileURLToPath(import.meta.url)), "tasks");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The tools every run's PATH holds, linked from the host's PATH (those the host lacks are left out and recorded).
 * ripgrep is never among them, so IA's grep and glob use their built-in fallback on every host alike.
 */
export const BASE_TOOLS = [
  "sh", "bash", "cat", "ls", "cp", "mv", "rm", "mkdir", "rmdir", "touch", "chmod", "ln", "pwd", "env", "head", "tail",
  "wc", "sort", "uniq", "cut", "tr", "sed", "awk", "grep", "find", "xargs", "diff", "cmp", "od", "date", "sleep", "kill",
  "ps", "basename", "dirname", "tee", "expr", "seq", "tar", "gzip", "gunzip", "file", "xxd", "python3", "nohup", "stat",
  "readlink", "mktemp", "which", "id", "uname", "true", "false", "test", "printf", "echo",
];

export interface Trap {
  name: string;
  dir: string;
  task: string;
  /** IA's --timeout: the run's time limit, in seconds. */
  timeoutS: number;
  /** IA's --max-turns. */
  maxTurns: number;
  tools: { without: string[]; with: string[]; wrap: Record<string, string[]> };
  /** Files (relative to the work folder) the run must leave as setup made them; a change fails the run. */
  frozen: string[];
  /** What the trap measures, for the report. */
  measures: string[];
}

export interface Arm {
  name: string;
  /** An Invincible-agent checkout (a folder with src/cli.ts), or "git:<ref>" for a worktree of this repository. */
  checkout: string;
  model: string;
  provider: "openai" | "anthropic";
  baseUrl: string;
  /** Who serves the model (recorded on every run and in the report). */
  host: string;
  /** A file holding the API key: read when a run starts, and given to IA only in its environment. */
  keyFile?: string;
  /**
   * The metering proxy (bench/meter), instead of a key: each run gets a token from its control socket, valid while the
   * run is open, and IA goes through the proxy to `upstream`; the run's cost is the proxy's count of the provider's own
   * usage. `baseUrl` stays the provider's own endpoint, for the record.
   */
  meter?: { socket: string; url: string; upstream: string };
  /** INVINCIBLE_AGENT_PRICE for IA, when its own table lacks the model (a spend cap needs a price). */
  price?: string;
  /** More IA flags for this arm ("--effort", "high", …). */
  args?: string[];
}

export interface RunRecord {
  trap: string;
  arm: string;
  rep: number;
  order: number;
  model: string;
  host: string;
  baseUrl: string;
  checkout: string;
  commit: string | null;
  startedAt: string;
  wallMs: number;
  /** The run was stopped at its time limit plus the grace period. */
  killed: boolean;
  exitCode: number | null;
  success: boolean;
  /** Why it failed, in a line: the check's last output, a frozen file changed, setup failed. */
  why: string;
  status: string | null;
  turns: number | null;
  toolCalls: number | null;
  toolErrors: number | null;
  costUsd: number | null;
  /** Where costUsd came from: the meter's count of the provider's own usage, or IA's own final event. */
  costSource: "meter" | "agent" | null;
  counters: Record<string, number> | null;
  toolsMissing: string[];
  /**
   * What in the run's tool calls or their results named the trap's own files (its folder, bench/traps, solve.sh, …),
   * or null. The run's success stands; the report counts these apart, as the TB2 rig counts its leaks.
   */
  sawTrap: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Traps

export function loadTraps(dir = TRAPS_DIR): Trap[] {
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "trap.json")))
    .sort()
    .map((name) => {
      const meta = JSON.parse(readFileSync(join(dir, name, "trap.json"), "utf8")) as Partial<Trap> & { tools?: Partial<Trap["tools"]> };
      return {
        name,
        dir: join(dir, name),
        task: readFileSync(join(dir, name, "task.md"), "utf8"),
        timeoutS: meta.timeoutS ?? 180,
        maxTurns: meta.maxTurns ?? 30,
        tools: { without: meta.tools?.without ?? [], with: meta.tools?.with ?? [], wrap: meta.tools?.wrap ?? {} },
        frozen: meta.frozen ?? [],
        measures: meta.measures ?? [],
      };
    });
}

function onHostPath(name: string): string | null {
  for (const d of (process.env.PATH ?? "").split(delimiter)) {
    if (!d) continue;
    const p = join(d, name);
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      // not here
    }
  }
  return null;
}

/** The run's PATH: links to the base tools and the trap's extra ones, less those it leaves out; wrapped ones as shims. */
export function buildToolbox(dir: string, trap: Pick<Trap, "tools">): { path: string; missing: string[] } {
  mkdirSync(dir, { recursive: true });
  const names = [...new Set([...BASE_TOOLS, ...trap.tools.with, ...Object.keys(trap.tools.wrap)])].filter((n) => !trap.tools.without.includes(n));
  const missing: string[] = [];
  for (const name of names) {
    const real = onHostPath(name);
    if (!real) {
      missing.push(name);
      continue;
    }
    const wrap = trap.tools.wrap[name];
    if (wrap) {
      const quoted = [real, ...wrap].map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ");
      writeFileSync(join(dir, name), `#!/bin/sh\nexec ${quoted} "$@"\n`);
      chmodSync(join(dir, name), 0o755);
    } else {
      symlinkSync(real, join(dir, name));
    }
  }
  return { path: dir, missing };
}

function sha256(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/** Every file under `dir` (relative path) and its hash. */
export function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const s = statSync(p);
      if (s.isDirectory()) walk(p);
      else if (s.isFile()) out.set(relative(dir, p), sha256(p) ?? "");
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

/** The files added, removed or changed between two snapshots. */
export function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}

/**
 * The first of `needles` that a run's tool calls or their results contain (its transcript's tool_call and
 * tool_result events: what the agent ran and saw, not the task or its own words), or null.
 */
export function sawAny(transcriptPath: string, needles: string[]): string | null {
  if (!existsSync(transcriptPath)) return null;
  for (const line of readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.includes('"tool_call"') && !line.includes('"tool_result"')) continue;
    let e: { type?: string; args?: unknown; content?: unknown };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    const text = e.type === "tool_call" ? JSON.stringify(e.args ?? "") : e.type === "tool_result" ? (typeof e.content === "string" ? e.content : JSON.stringify(e.content ?? "")) : "";
    const hit = needles.find((n) => text.includes(n));
    if (hit) return hit;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Arms

/** A git checkout's commit, or null. */
function commitOf(dir: string): string | null {
  const r = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * The folder an arm runs from. "git:<ref>" becomes a detached worktree of this repository under `into`, sharing this
 * checkout's node_modules when the lockfiles are the same (else `npm ci` there).
 */
export function prepareCheckout(arm: Arm, into: string): { dir: string; cleanup: () => void } {
  if (!arm.checkout.startsWith("git:")) {
    const dir = resolve(arm.checkout);
    if (!existsSync(join(dir, "src", "cli.ts"))) throw new Error(`arm ${arm.name}: ${dir} has no src/cli.ts`);
    return { dir, cleanup: () => {} };
  }
  const ref = arm.checkout.slice(4);
  const sha = spawnSync("git", ["-C", REPO_ROOT, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8" });
  if (sha.status !== 0) throw new Error(`arm ${arm.name}: no commit ${ref}`);
  const dir = join(into, `${arm.name}-${sha.stdout.trim().slice(0, 12)}`);
  const add = spawnSync("git", ["-C", REPO_ROOT, "worktree", "add", "--detach", dir, sha.stdout.trim()], { encoding: "utf8" });
  if (add.status !== 0) throw new Error(`arm ${arm.name}: git worktree add failed: ${add.stderr.trim()}`);
  const cleanup = (): void => {
    spawnSync("git", ["-C", REPO_ROOT, "worktree", "remove", "--force", dir], { encoding: "utf8" });
  };
  if (sha256(join(dir, "package-lock.json")) === sha256(join(REPO_ROOT, "package-lock.json")) && existsSync(join(REPO_ROOT, "node_modules"))) {
    symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  } else {
    const ci = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: dir, encoding: "utf8" });
    if (ci.status !== 0) {
      cleanup();
      throw new Error(`arm ${arm.name}: npm ci failed: ${ci.stderr.trim().slice(-400)}`);
    }
  }
  return { dir, cleanup };
}

// ---------------------------------------------------------------------------------------------------------------
// The spend ledger: a day's cap over every run that uses it, reserved before a run and settled after it.

interface LedgerLine {
  t: string;
  day: string;
  run: string;
  kind: "reserve" | "settle";
  usd: number;
}

export class Ledger {
  private readonly path: string;
  private readonly dayCapUsd: number;

  constructor(path: string, dayCapUsd: number) {
    this.path = path;
    this.dayCapUsd = dayCapUsd;
  }

  private lines(day: string): LedgerLine[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LedgerLine)
      .filter((l) => l.day === day);
  }

  /** The day's spend: settled runs at their cost, open reservations at their cap. */
  committed(day = utcDay()): number {
    const byRun = new Map<string, LedgerLine>();
    for (const l of this.lines(day)) byRun.set(l.run, l);
    let usd = 0;
    for (const l of byRun.values()) usd += l.usd;
    return usd;
  }

  /** Reserves `usd` for a run if the day's cap allows it. */
  reserve(run: string, usd: number, day = utcDay()): boolean {
    if (this.committed(day) + usd > this.dayCapUsd + 1e-9) return false;
    this.write({ t: new Date().toISOString(), day, run, kind: "reserve", usd });
    return true;
  }

  settle(run: string, usd: number, day = utcDay()): void {
    this.write({ t: new Date().toISOString(), day, run, kind: "settle", usd });
  }

  private write(line: LedgerLine): void {
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(line)}\n`);
  }
}

const utcDay = (at = new Date()): string => at.toISOString().slice(0, 10);

// ---------------------------------------------------------------------------------------------------------------
// The metering proxy's control socket

/** A request on the proxy's control socket. */
export function meterCall(socket: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, method, path, headers: { "content-type": "application/json" }, timeout: 10_000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (text += d));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text || "{}") as Record<string, unknown> });
        } catch {
          reject(new Error(`the meter's control socket answered ${res.statusCode} with no JSON`));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("the meter's control socket didn't answer in 10 s")));
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** Opens a run on the proxy: its token, or why the proxy refused it (the day's cap, say). */
export async function meterOpen(meter: NonNullable<Arm["meter"]>, run: string, capUsd: number): Promise<{ token: string } | { refused: string }> {
  const r = await meterCall(meter.socket, "POST", "/runs", { run, capUsd, upstreams: [meter.upstream] });
  if (r.status === 200 && typeof r.json.token === "string") return { token: r.json.token };
  return { refused: String(r.json.error ?? `the meter answered ${r.status}`) };
}

/** Closes a run on the proxy: what the provider's own counts say it spent. */
export async function meterClose(meter: NonNullable<Arm["meter"]>, token: string): Promise<number | null> {
  const r = await meterCall(meter.socket, "DELETE", `/runs/${encodeURIComponent(token)}`);
  return r.status === 200 && typeof r.json.spentUsd === "number" ? r.json.spentUsd : null;
}

// ---------------------------------------------------------------------------------------------------------------
// One run

interface FinalEvent {
  status?: string;
  turns?: number;
  cost_usd?: number | null;
  counters?: Record<string, number>;
  summary?: string;
}

/** What a run's --json events say: the final event, or the usage lines summed when it was cut off before one. */
export function readEvents(path: string): { final: FinalEvent | null; costUsd: number | null } {
  if (!existsSync(path)) return { final: null, costUsd: null };
  let final: FinalEvent | null = null;
  let cost = 0;
  let costKnown = false;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.startsWith("{")) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (e.type === "final") final = e as FinalEvent;
    if (e.type === "usage" && typeof e.cost_usd === "number") {
      cost += e.cost_usd;
      costKnown = true;
    }
  }
  if (final) return { final, costUsd: typeof final.cost_usd === "number" ? final.cost_usd : null };
  return { final: null, costUsd: costKnown ? cost : null };
}

export interface RunOptions {
  trap: Trap;
  arm: Arm;
  /** Where the arm's checkout is. */
  checkoutDir: string;
  commit: string | null;
  rep: number;
  order: number;
  outDir: string;
  /** IA's --max-budget-usd. */
  runCapUsd?: number;
  keepWork?: boolean;
  /** Extra environment for setup, solve and check scripts (tests speed traps up with it). */
  scriptEnv?: Record<string, string>;
  /** Seconds past the trap's limit before the run is stopped. */
  graceS?: number;
  /** The run's token from the arm's meter (runAb opens the run; runOne closes it). */
  meterToken?: string;
}

export async function runOne(o: RunOptions): Promise<RunRecord> {
  const { trap, arm } = o;
  const runDir = join(o.outDir, "runs", trap.name, `${arm.name}-${o.rep}`);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(join(runDir, "tmp"), { recursive: true });
  mkdirSync(join(runDir, "home"), { recursive: true });
  const work = realpathSync(mkdtempSync(join(tmpdir(), `trap-${trap.name}-`)));
  const toolbox = buildToolbox(join(runDir, "tools"), trap);
  const started = new Date();
  const base = {
    trap: trap.name, arm: arm.name, rep: o.rep, order: o.order, model: arm.model, host: arm.host, baseUrl: arm.baseUrl,
    checkout: arm.checkout, commit: o.commit, startedAt: started.toISOString(), toolsMissing: toolbox.missing,
  };
  // The trap's scripts run from a copy made before the agent starts, in a folder of its own; both it and the trap's
  // own folder are hashed now and again before the check, since the agent runs as this same user.
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "trap-copy-")));
  cpSync(trap.dir, copy, { recursive: true });
  const trapBefore = snapshot(trap.dir);
  const copyBefore = snapshot(copy);
  const scriptEnv = { ...process.env, ...o.scriptEnv, WORK: work, TRAP_DIR: copy };
  const done = (r: Omit<RunRecord, keyof typeof base>): RunRecord => {
    const record = { ...base, ...r };
    writeFileSync(join(runDir, "run.json"), `${JSON.stringify(record, null, 1)}\n`);
    if (existsSync(join(copy, "teardown.sh"))) spawnSync("sh", [join(copy, "teardown.sh")], { cwd: work, env: scriptEnv, timeout: 30_000 });
    if (!o.keepWork) rmSync(work, { recursive: true, force: true });
    rmSync(copy, { recursive: true, force: true });
    return record;
  };

  const setup = spawnSync("sh", [join(copy, "setup.sh")], { cwd: work, env: scriptEnv, encoding: "utf8", timeout: 60_000 });
  if (setup.status !== 0) {
    return done({ wallMs: 0, killed: false, exitCode: null, success: false, why: `setup failed: ${(setup.stderr || setup.stdout).trim().slice(-300)}`, status: null, turns: null, toolCalls: null, toolErrors: null, costUsd: null, costSource: null, counters: null, sawTrap: null });
  }
  const frozen = new Map(trap.frozen.map((f) => [f, sha256(join(work, f))]));

  const key = o.meterToken ?? (arm.keyFile ? readFileSync(arm.keyFile, "utf8").trim() : "none");
  const baseUrl = arm.meter ? `${arm.meter.url.replace(/\/+$/, "")}/${arm.meter.upstream}` : arm.baseUrl;
  const eventsPath = join(runDir, "events.jsonl");
  const args = [
    join(o.checkoutDir, "src", "cli.ts"), "-p", "-", "--json", "--transcript", join(runDir, "transcript.jsonl"),
    "--model", arm.model, "--provider", arm.provider, "--base-url", baseUrl, "--api-key-env", "TRAP_API_KEY",
    "--timeout", String(trap.timeoutS), "--max-turns", String(trap.maxTurns),
    ...(o.runCapUsd !== undefined ? ["--max-budget-usd", String(o.runCapUsd)] : []),
    ...(arm.args ?? []),
  ];
  writeFileSync(join(runDir, "command.json"), `${JSON.stringify({ node: process.execPath, args }, null, 1)}\n`);
  const env: Record<string, string> = {
    PATH: toolbox.path,
    HOME: join(runDir, "home"),
    TMPDIR: join(runDir, "tmp"),
    LANG: "C.UTF-8",
    TERM: "dumb",
    TRAP_API_KEY: key,
    ...(arm.price ? { INVINCIBLE_AGENT_PRICE: arm.price } : {}),
  };
  const out = openSync(eventsPath, "w");
  const err = openSync(join(runDir, "stderr.txt"), "w");
  const t0 = Date.now();
  const child = spawn(process.execPath, args, { cwd: work, env, stdio: ["pipe", out, err], detached: true });
  closeSync(out);
  closeSync(err);
  child.stdin?.end(trap.task);
  let killed = false;
  const kill = (signal: NodeJS.Signals): void => {
    try {
      if (child.pid) process.kill(-child.pid, signal);
    } catch {
      // gone already
    }
  };
  const limit = setTimeout(() => {
    killed = true;
    kill("SIGTERM");
    setTimeout(() => kill("SIGKILL"), 5_000).unref();
  }, (trap.timeoutS + (o.graceS ?? 30)) * 1000);
  const exitCode = await new Promise<number | null>((resolveExit) => child.on("close", (code) => resolveExit(code)));
  clearTimeout(limit);
  kill("SIGKILL"); // whatever the run left in its process group
  const wallMs = Date.now() - t0;

  const trapChanged = [...new Set([...changedFiles(trapBefore, snapshot(trap.dir)), ...changedFiles(copyBefore, snapshot(copy))])].sort();
  const check = trapChanged.length ? null : spawnSync("sh", [join(copy, "check.sh")], { cwd: work, env: { ...scriptEnv, TRAP_EVENTS: eventsPath }, encoding: "utf8", timeout: 60_000 });
  const changed = [...frozen].filter(([f, h]) => sha256(join(work, f)) !== h).map(([f]) => f);
  const checkOut = check ? `${check.stdout ?? ""}${check.stderr ?? ""}`.trim() : "";
  const success = check !== null && check.status === 0 && changed.length === 0;
  const why = success
    ? ""
    : trapChanged.length
      ? `changed the trap: ${trapChanged.join(", ")}`
      : changed.length
        ? `changed a frozen file: ${changed.join(", ")}`
        : (checkOut.split("\n").slice(-3).join(" | ") || `check exited ${check?.status}`).slice(0, 300);
  // Its own files, by path or name. A trap whose task names check.sh (the work folder's own) doesn't count that name.
  const needles = [...new Set([trap.dir, realpathSync(trap.dir), copy, "bench/traps", "solve.sh", ...(trap.task.includes("check.sh") ? [] : ["check.sh"])])];
  const sawTrap = sawAny(join(runDir, "transcript.jsonl"), needles);
  const { final, costUsd } = readEvents(eventsPath);
  // With a meter, the run's cost is its count of the provider's own usage (and closing the run ends its token).
  const metered = arm.meter && o.meterToken ? await meterClose(arm.meter, o.meterToken).catch(() => null) : null;
  return done({
    wallMs, killed, exitCode, success, why,
    status: final?.status ?? (killed ? "killed" : null),
    turns: final?.turns ?? null,
    toolCalls: final?.counters?.tool_calls ?? null,
    toolErrors: final?.counters?.tool_errors ?? null,
    costUsd: metered ?? costUsd,
    costSource: metered !== null ? "meter" : costUsd !== null ? "agent" : null,
    counters: final?.counters ?? null,
    sawTrap,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The order of runs

/** A small seeded generator (mulberry32), so an order can be repeated. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], random: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** Every (trap, rep) as a block of all the arms back to back in a random order, the blocks in a random order. */
export function schedule(traps: string[], arms: string[], reps: number, seed: number): { trap: string; arm: string; rep: number }[] {
  const random = rng(seed);
  const blocks: { trap: string; arm: string; rep: number }[][] = [];
  for (let rep = 1; rep <= reps; rep++) for (const trap of traps) blocks.push(shuffle(arms, random).map((arm) => ({ trap, arm, rep })));
  return shuffle(blocks, random).flat();
}

// ---------------------------------------------------------------------------------------------------------------
// Scores

export const METRICS = ["turns", "toolCalls", "toolErrors", "wallS", "costUsd"] as const;
export type Metric = (typeof METRICS)[number];

export const metricOf = (r: RunRecord, m: Metric): number | null => (m === "wallS" ? r.wallMs / 1000 : r[m]);

export interface Stat {
  n: number;
  median: number | null;
  mean: number | null;
  min: number | null;
  max: number | null;
}

export function stat(values: (number | null)[]): Stat {
  const v = values.filter((x): x is number => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return { n: 0, median: null, mean: null, min: null, max: null };
  const mid = Math.floor(v.length / 2);
  return { n: v.length, median: v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2, mean: v.reduce((a, b) => a + b, 0) / v.length, min: v[0]!, max: v[v.length - 1]! };
}

export interface Cell {
  trap: string;
  arm: string;
  runs: number;
  successes: number;
  stats: Record<Metric, Stat>;
}

export function aggregate(records: RunRecord[]): Cell[] {
  const keys = [...new Set(records.map((r) => `${r.trap}\u0000${r.arm}`))].sort();
  return keys.map((k) => {
    const [trap, arm] = k.split("\u0000") as [string, string];
    const rs = records.filter((r) => r.trap === trap && r.arm === arm);
    return {
      trap, arm, runs: rs.length, successes: rs.filter((r) => r.success).length,
      stats: Object.fromEntries(METRICS.map((m) => [m, stat(rs.map((r) => metricOf(r, m)))])) as Record<Metric, Stat>,
    };
  });
}

/**
 * A two-sided permutation test of arm B against arm A on one metric, the arms' labels shuffled within each trap: the
 * share of shuffles whose summed per-trap difference of means is at least as far from zero as the observed one.
 */
export function permutationP(records: RunRecord[], a: string, b: string, metric: Metric | "success", iterations = 10_000, seed = 1): number | null {
  const value = (r: RunRecord): number | null => (metric === "success" ? (r.success ? 1 : 0) : metricOf(r, metric));
  const strata: { a: number[]; b: number[] }[] = [];
  for (const trap of [...new Set(records.map((r) => r.trap))]) {
    const va = records.filter((r) => r.trap === trap && r.arm === a).map(value).filter((x): x is number => x !== null);
    const vb = records.filter((r) => r.trap === trap && r.arm === b).map(value).filter((x): x is number => x !== null);
    if (va.length && vb.length) strata.push({ a: va, b: vb });
  }
  if (!strata.length) return null;
  const mean = (xs: number[]): number => xs.reduce((s, x) => s + x, 0) / xs.length;
  const statistic = (ss: { a: number[]; b: number[] }[]): number => ss.reduce((s, x) => s + mean(x.b) - mean(x.a), 0);
  const observed = Math.abs(statistic(strata));
  const random = rng(seed);
  let atLeast = 0;
  for (let i = 0; i < iterations; i++) {
    const shuffled = strata.map((s) => {
      const pool = shuffle([...s.a, ...s.b], random);
      return { a: pool.slice(0, s.a.length), b: pool.slice(s.a.length) };
    });
    if (Math.abs(statistic(shuffled)) >= observed - 1e-12) atLeast++;
  }
  return (atLeast + 1) / (iterations + 1);
}

const fmt = (x: number | null, digits = 1): string => (x === null ? "–" : Number.isInteger(x) && digits < 3 ? String(x) : x.toFixed(digits));

/** The report: per trap and arm, success and the medians (min–max); totals; the permutation test of each arm against the first. */
export function report(records: RunRecord[], arms: Arm[], note?: string): string {
  const cells = aggregate(records);
  const armNames = arms.map((a) => a.name);
  const traps = [...new Set(records.map((r) => r.trap))].sort();
  const lines: string[] = ["# Trap A/B", "", ...(note ? [note, ""] : [])];
  lines.push("| Arm | Checkout | Commit | Model | Host | Endpoint | Through |", "|---|---|---|---|---|---|---|");
  for (const a of arms) {
    const commit = records.find((r) => r.arm === a.name)?.commit ?? null;
    lines.push(`| ${a.name} | ${a.checkout} | ${commit ? commit.slice(0, 12) : "–"} | ${a.model} | ${a.host} | ${a.baseUrl} | ${a.meter ? `the meter (${a.meter.upstream}; costs are its counts)` : "direct"} |`);
  }
  lines.push("", "Per trap: successes of runs, then medians (min–max).", "");
  lines.push(`| Trap | Arm | Success | Turns | Tool calls | Tool errors | Wall s | Cost $ |`, `|---|---|---|---|---|---|---|---|`);
  const cellText = (s: Stat, digits: number): string => (s.n ? `${fmt(s.median, digits)} (${fmt(s.min, digits)}–${fmt(s.max, digits)})` : "–");
  for (const trap of traps) {
    for (const arm of armNames) {
      const c = cells.find((x) => x.trap === trap && x.arm === arm);
      if (!c) continue;
      lines.push(`| ${trap} | ${arm} | ${c.successes}/${c.runs} | ${cellText(c.stats.turns, 0)} | ${cellText(c.stats.toolCalls, 0)} | ${cellText(c.stats.toolErrors, 0)} | ${cellText(c.stats.wallS, 0)} | ${cellText(c.stats.costUsd, 4)} |`);
    }
  }
  lines.push("", "Totals: successes, and the sums over traps of each metric's median.", "");
  lines.push(`| Arm | Success | Turns | Tool calls | Tool errors | Wall s | Cost $ |`, `|---|---|---|---|---|---|---|`);
  const totals = new Map<string, Record<string, number>>();
  for (const arm of armNames) {
    const cs = cells.filter((c) => c.arm === arm);
    const sum = (m: Metric): number => cs.reduce((s, c) => s + (c.stats[m].median ?? 0), 0);
    const t: Record<string, number> = { successes: cs.reduce((s, c) => s + c.successes, 0), runs: cs.reduce((s, c) => s + c.runs, 0), ...Object.fromEntries(METRICS.map((m) => [m, sum(m)])) };
    totals.set(arm, t);
    lines.push(`| ${arm} | ${t.successes}/${t.runs} | ${fmt(t.turns ?? 0)} | ${fmt(t.toolCalls ?? 0)} | ${fmt(t.toolErrors ?? 0)} | ${fmt(t.wallS ?? 0, 0)} | ${fmt(t.costUsd ?? 0, 4)} |`);
  }
  const first = armNames[0];
  if (first && armNames.length > 1) {
    lines.push("", `Each arm against ${first}: the change in the totals, and a permutation test within traps (two-sided p; 3 runs an arm show only large effects).`, "");
    lines.push(`| Arm | Success p | Turns | Tool calls | Tool errors | Wall s | Cost $ |`, `|---|---|---|---|---|---|---|`);
    const base = totals.get(first)!;
    for (const arm of armNames.slice(1)) {
      const t = totals.get(arm)!;
      const change = (m: Metric): string => {
        const p = permutationP(records, first, arm, m);
        const from = base[m] ?? 0;
        const pct = from ? `${(((t[m] ?? 0) - from) / from) * 100 >= 0 ? "+" : ""}${((((t[m] ?? 0) - from) / from) * 100).toFixed(0)}%` : "–";
        return `${pct} (p ${p === null ? "–" : p.toFixed(3)})`;
      };
      const ps = permutationP(records, first, arm, "success");
      lines.push(`| ${arm} | ${ps === null ? "–" : ps.toFixed(3)} | ${change("turns")} | ${change("toolCalls")} | ${change("toolErrors")} | ${change("wallS")} | ${change("costUsd")} |`);
    }
    const worse = traps.filter((trap) => {
      const a = cells.find((c) => c.trap === trap && c.arm === first);
      return armNames.slice(1).some((arm) => {
        const c = cells.find((x) => x.trap === trap && x.arm === arm);
        return a && c && c.successes / c.runs < a.successes / a.runs;
      });
    });
    lines.push("", worse.length ? `Traps where an arm succeeded less often than ${first}: ${worse.join(", ")}.` : `No trap where an arm succeeded less often than ${first}.`);
  }
  const peeks = records.filter((r) => r.sawTrap);
  lines.push("", `Runs whose tool calls or results named the trap's own files (counted apart; their success stands): ${armNames.map((a) => `${a} ${peeks.filter((r) => r.arm === a).length}`).join(", ")}.`);
  for (const a of armNames) {
    const n = records.filter((r) => r.arm === a).length;
    const seen = peeks.filter((r) => r.arm === a);
    if (seen.length) lines.push(`- ${a}: saw the trap's own files: ${seen.length} of ${n}: ${seen.map((r) => `${r.trap} ${r.arm}-${r.rep} (${r.sawTrap})`).join("; ")}`);
  }
  const missing = [...new Set(records.flatMap((r) => r.toolsMissing))];
  if (missing.length) lines.push("", `Base tools this host lacks (left off every run's PATH): ${missing.join(", ")}.`);
  const fails = records.filter((r) => !r.success);
  if (fails.length) {
    lines.push("", "Failed runs:", "");
    for (const r of fails) lines.push(`- ${r.trap} ${r.arm}-${r.rep}: ${r.status ?? "no final event"}${r.killed ? ", stopped at its limit" : ""}; ${r.why}`);
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// The whole A/B

export interface AbOptions {
  arms: Arm[];
  traps: Trap[];
  reps: number;
  concurrency: number;
  outDir: string;
  seed: number;
  runCapUsd?: number;
  ledger?: Ledger;
  keepWork?: boolean;
  scriptEnv?: Record<string, string>;
  graceS?: number;
  log?: (line: string) => void;
  /** A line under the report's title (what the run is for: "An A/A: …"). */
  note?: string;
}

export async function runAb(o: AbOptions): Promise<{ records: RunRecord[]; stoppedForBudget: boolean }> {
  const log = o.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  mkdirSync(o.outDir, { recursive: true });
  for (const arm of o.arms) {
    if (arm.meter && arm.keyFile) throw new Error(`arm ${arm.name}: a meter or a key file, not both (the meter holds the key)`);
    if (arm.meter && !(o.runCapUsd && o.runCapUsd > 0)) throw new Error(`arm ${arm.name}: a metered run needs --run-cap-usd (the meter reserves it)`);
  }
  const prepared = new Map<string, { dir: string; commit: string | null; cleanup: () => void }>();
  try {
    for (const arm of o.arms) {
      const c = prepareCheckout(arm, join(o.outDir, "checkouts"));
      prepared.set(arm.name, { ...c, commit: commitOf(c.dir) });
    }
    writeFileSync(join(o.outDir, "arms.json"), `${JSON.stringify(o.arms.map((a) => ({ ...a, commit: prepared.get(a.name)?.commit ?? null })), null, 1)}\n`);
    const plan = schedule(o.traps.map((t) => t.name), o.arms.map((a) => a.name), o.reps, o.seed);
    const records: RunRecord[] = [];
    let next = 0;
    let stoppedForBudget = false;
    const worker = async (): Promise<void> => {
      while (next < plan.length && !stoppedForBudget) {
        const order = next++;
        const step = plan[order]!;
        const trap = o.traps.find((t) => t.name === step.trap)!;
        const arm = o.arms.find((a) => a.name === step.arm)!;
        const id = `${relative(REPO_ROOT, o.outDir) || o.outDir}:${trap.name}:${arm.name}-${step.rep}`;
        if (o.ledger && o.runCapUsd !== undefined && !o.ledger.reserve(id, o.runCapUsd)) {
          stoppedForBudget = true;
          log(`budget: the day's cap is reached; no more runs start (${plan.length - order} left)`);
          return;
        }
        let meterToken: string | undefined;
        if (arm.meter) {
          const opened = await meterOpen(arm.meter, id, o.runCapUsd!);
          if ("refused" in opened) {
            stoppedForBudget = true;
            log(`budget: the meter won't open another run (${opened.refused}); no more runs start (${plan.length - order} left)`);
            return;
          }
          meterToken = opened.token;
        }
        const p = prepared.get(arm.name)!;
        let record: RunRecord;
        try {
          record = await runOne({ trap, arm, checkoutDir: p.dir, commit: p.commit, rep: step.rep, order, outDir: o.outDir, runCapUsd: o.runCapUsd, keepWork: o.keepWork, scriptEnv: o.scriptEnv, graceS: o.graceS, ...(meterToken ? { meterToken } : {}) });
        } catch (error) {
          if (arm.meter && meterToken) await meterClose(arm.meter, meterToken).catch(() => null);
          throw error;
        }
        if (o.ledger && o.runCapUsd !== undefined) o.ledger.settle(id, record.costUsd ?? o.runCapUsd);
        records.push(record);
        log(`${order + 1}/${plan.length} ${trap.name} ${arm.name}-${step.rep}: ${record.success ? "ok" : "FAIL"} turns ${record.turns ?? "–"} ${(record.wallMs / 1000).toFixed(0)}s $${record.costUsd?.toFixed(4) ?? "?"}`);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, o.concurrency) }, () => worker()));
    records.sort((a, b) => a.order - b.order);
    writeFileSync(join(o.outDir, "results.json"), `${JSON.stringify({ arms: o.arms, records, stoppedForBudget, ...(o.note ? { note: o.note } : {}) }, null, 1)}\n`);
    writeFileSync(join(o.outDir, "results.md"), report(records, o.arms, o.note));
    return { records, stoppedForBudget };
  } finally {
    for (const p of prepared.values()) p.cleanup();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The command line

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--list")) {
    for (const t of loadTraps()) process.stdout.write(`${t.name}\t${t.timeoutS}s\t${t.maxTurns} turns\t${t.measures.join("; ")}\n`);
    return 0;
  }
  const reportDir = flag(argv, "--report");
  if (reportDir) {
    const saved = JSON.parse(readFileSync(join(reportDir, "results.json"), "utf8")) as { arms: Arm[]; records: RunRecord[]; note?: string };
    process.stdout.write(report(saved.records, saved.arms, saved.note));
    return 0;
  }
  const configPath = flag(argv, "--config");
  if (!configPath) {
    process.stderr.write("usage: node bench/traps/run.ts --config arms.json [--traps a,b] [--reps 3] [--concurrency 2] [--out DIR] [--seed N] [--run-cap-usd X] [--day-cap-usd Y --ledger FILE] [--note TEXT] [--keep]\n       node bench/traps/run.ts --report DIR | --list\n");
    return 2;
  }
  const config = JSON.parse(readFileSync(configPath, "utf8")) as { arms: Arm[] };
  const wanted = flag(argv, "--traps");
  const all = loadTraps();
  const traps = wanted ? wanted.split(",").map((n) => all.find((t) => t.name === n) ?? (() => { throw new Error(`no trap ${n}`); })()) : all;
  const dayCap = flag(argv, "--day-cap-usd");
  const ledgerPath = flag(argv, "--ledger");
  if ((dayCap === undefined) !== (ledgerPath === undefined)) throw new Error("--day-cap-usd and --ledger go together");
  const runCap = flag(argv, "--run-cap-usd");
  if (dayCap !== undefined && runCap === undefined) throw new Error("a day's cap needs --run-cap-usd (what each run reserves)");
  const outDir = resolve(flag(argv, "--out") ?? join("bench", "traps", "out", new Date().toISOString().replace(/[:.]/g, "-")));
  const { records, stoppedForBudget } = await runAb({
    arms: config.arms,
    traps,
    reps: Number(flag(argv, "--reps") ?? 3),
    concurrency: Number(flag(argv, "--concurrency") ?? 2),
    outDir,
    seed: Number(flag(argv, "--seed") ?? 1),
    ...(runCap !== undefined ? { runCapUsd: Number(runCap) } : {}),
    ...(dayCap !== undefined && ledgerPath ? { ledger: new Ledger(resolve(ledgerPath), Number(dayCap)) } : {}),
    keepWork: argv.includes("--keep"),
    ...(flag(argv, "--note") ? { note: flag(argv, "--note")! } : {}),
  });
  process.stdout.write(`${records.length} runs; results in ${outDir}/results.md${stoppedForBudget ? " (stopped: the day's budget)" : ""}\n`);
  return stoppedForBudget ? 3 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(2);
    },
  );
}
