/**
 * The metering proxy (bench/meter): a run's token in place of the provider's key, the provider's own usage counted
 * and priced, a run's cap and the day's cap held with HTTP 402, the spare key used only after the first is refused,
 * and Invincible-agent itself running through it. The fake model stands in for the providers.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { Meter, type MeterConfig } from "../bench/meter/proxy.ts";
import { costOf, modelInfo } from "../src/providers/models.ts";
import { startFakeModel, type FakeModel, type FakeTurn } from "./helpers/fake-model.ts";
import { ROOT, tempDir } from "./helpers/run.ts";

const KEY = "sk-placeholder-upstream-key";
const SPARE = "sk-placeholder-spare-key";
const KEY_A = "sk-ant-api03-placeholder-upstream";

/** A request on the control socket. */
function control(socketPath: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d: string) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text || "{}") as Record<string, unknown> }));
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const chat = (model = "deepseek-flash"): string =>
  JSON.stringify({ model, stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hi" }] });

const expectedCost = (input: number, output: number, model = "deepseek-flash"): number =>
  costOf({ inputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: output }, modelInfo(model, {}).price)!;

describe("the metering proxy", () => {
  let dir: ReturnType<typeof tempDir>;
  const fakes: FakeModel[] = [];
  const meters: Meter[] = [];
  const keyFile = (name: string, key: string, mode = 0o600): string => {
    const p = join(dir.path, name);
    writeFileSync(p, `${key}\n`);
    chmodSync(p, mode);
    return p;
  };
  const turns = (n: number, turn: FakeTurn = { text: "hello" }): FakeTurn[] => Array.from({ length: n }, () => turn);
  /** A proxy over the given upstreams; its listening address and control socket. */
  const startMeter = async (name: string, upstreams: MeterConfig["upstreams"], dayCapUsd = 1): Promise<{ meter: Meter; base: string; socket: string; config: MeterConfig }> => {
    const config: MeterConfig = { listen: ["127.0.0.1:0"], control: join(dir.path, `${name}.sock`), stateDir: join(dir.path, `${name}-state`), dayCapUsd, upstreams };
    const meter = new Meter(config);
    meters.push(meter);
    const { addresses } = await meter.start();
    return { meter, base: `http://${addresses[0]}`, socket: config.control, config };
  };
  const fake = async (style: "openai" | "anthropic", script: FakeTurn[]): Promise<FakeModel> => {
    const f = await startFakeModel(style, script);
    fakes.push(f);
    return f;
  };
  const post = async (url: string, headers: Record<string, string>, body: string): Promise<{ status: number; text: string }> => {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
    return { status: r.status, text: await r.text() };
  };

  before(() => {
    dir = tempDir("meter-");
  });
  after(async () => {
    for (const m of meters) await m.stop();
    for (const f of fakes) await f.close();
    dir.cleanup();
  });

  it("forwards a run's request with the provider's key in place of the run's token, and counts the provider's usage", async () => {
    const up = await fake("openai", turns(5));
    const m = await startMeter("a", { deep: { baseUrl: up.url, format: "openai", keyFile: keyFile("k1", KEY) } });
    const opened = await control(m.socket, "POST", "/runs", { run: "trap-1", capUsd: 0.5 });
    assert.equal(opened.status, 200);
    const token = String(opened.json.token);
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat());
    assert.equal(r.status, 200);
    assert.match(r.text, /hello/);
    assert.equal(up.requests.at(-1)!.headers.authorization, `Bearer ${KEY}`, "the provider got the real key");
    assert.ok(!JSON.stringify(up.requests.at(-1)!.headers).includes(token), "and not the run's token");
    const want = expectedCost(1000, 50);
    const status = await control(m.socket, "GET", "/status");
    assert.ok(Math.abs(Number(status.json.spentTodayUsd) - want) < 1e-12, JSON.stringify(status.json));
    assert.deepEqual(status.json.monthToDateUsd, { deep: Number(status.json.spentTodayUsd) });
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    assert.deepEqual([closed.json.run, closed.json.requests], ["trap-1", 1]);
    const log = readFileSync(join(m.config.stateDir, "requests.jsonl"), "utf8");
    assert.match(log, /"inputTokens":1000,.*"outputTokens":50/);
    for (const f of ["requests.jsonl", "ledger.jsonl"]) {
      const text = readFileSync(join(m.config.stateDir, f), "utf8");
      assert.ok(!text.includes(KEY) && !text.includes(token), `${f} holds no key or token`);
      assert.equal(statSync(join(m.config.stateDir, f)).mode & 0o777, 0o600);
    }
    assert.equal(statSync(m.socket).mode & 0o777, 0o660, "the control socket: its owner and group only");
  });

  it("refuses a request without an open run's token, and once its run has closed", async () => {
    const up = await fake("openai", turns(5));
    const m = await startMeter("b", { deep: { baseUrl: up.url, format: "openai", keyFile: keyFile("k2", KEY) } });
    assert.equal((await post(`${m.base}/deep/chat/completions`, {}, chat())).status, 401);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: "Bearer meter-not-a-run" }, chat())).status, 401);
    const token = String((await control(m.socket, "POST", "/runs", { run: "r", capUsd: 0.1 })).json.token);
    await control(m.socket, "DELETE", `/runs/${token}`);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 401);
    assert.equal(up.requests.length, 0, "nothing reached the provider");
  });

  it("stops a run at its cap with 402", async () => {
    const up = await fake("openai", turns(5));
    const one = expectedCost(1000, 50);
    const m = await startMeter("c", { deep: { baseUrl: up.url, format: "openai", keyFile: keyFile("k3", KEY) } });
    const small = String((await control(m.socket, "POST", "/runs", { run: "small", capUsd: one / 2 })).json.token);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${small}` }, chat())).status, 200);
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${small}` }, chat());
    assert.equal(r.status, 402);
    assert.match((JSON.parse(r.text) as { error: { message: string } }).error.message, /this run's cap/);
    assert.equal(up.requests.length, 1);
  });

  it("refuses a run the day can't hold, and every request once the day's cap is reached, with 402", async () => {
    const up = await fake("openai", turns(10));
    const one = expectedCost(1000, 50);
    const m = await startMeter("c2", { deep: { baseUrl: up.url, format: "openai", keyFile: keyFile("k3b", KEY) } }, one * 2.5);
    const r1 = String((await control(m.socket, "POST", "/runs", { run: "r1", capUsd: one * 1.1 })).json.token);
    const r2 = String((await control(m.socket, "POST", "/runs", { run: "r2", capUsd: one * 1.1 })).json.token);
    assert.equal((await control(m.socket, "POST", "/runs", { run: "r3", capUsd: one * 0.5 })).status, 402, "2.2 reserved and 0.5 more would cross 2.5");
    for (const t of [r1, r2, r1]) assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${t}` }, chat())).status, 200);
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${r2}` }, chat());
    assert.equal(r.status, 402, "r2 has budget left, but the day's cap is reached");
    assert.match((JSON.parse(r.text) as { error: { message: string } }).error.message, /the day's cap/);
    assert.equal(up.requests.length, 3);
  });

  it("speaks Anthropic's way to an Anthropic upstream: the key as x-api-key, the usage from the stream's events", async () => {
    const up = await fake("anthropic", turns(3, { text: "hi there", usage: { input: 1200, output: 80, cached: 300, written: 40 } }));
    const m = await startMeter("d", { anth: { baseUrl: up.url, format: "anthropic", keyFile: keyFile("k4", KEY_A) } });
    const token = String((await control(m.socket, "POST", "/runs", { run: "a", capUsd: 1 })).json.token);
    const body = JSON.stringify({ model: "claude-haiku-5-5", stream: true, max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
    const r = await post(`${m.base}/anth/v1/messages`, { "x-api-key": token, "anthropic-version": "2023-06-01" }, body);
    assert.equal(r.status, 200);
    assert.equal(up.requests.at(-1)!.headers["x-api-key"], KEY_A);
    assert.equal(up.requests.at(-1)!.headers["anthropic-version"], "2023-06-01", "other headers pass through");
    const log = readFileSync(join(m.config.stateDir, "requests.jsonl"), "utf8");
    assert.match(log, /"inputTokens":1200,"cacheReadTokens":300,"cacheWriteTokens":40,"outputTokens":80/);
  });

  it("refuses a model it has no price for, before calling the provider", async () => {
    const up = await fake("openai", turns(2));
    const m = await startMeter("e", { deep: { baseUrl: up.url, format: "openai", keyFile: keyFile("k5", KEY) } });
    const token = String((await control(m.socket, "POST", "/runs", { run: "x", capUsd: 1 })).json.token);
    const r = await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat("mystery-model-9"));
    assert.equal(r.status, 400);
    assert.match((JSON.parse(r.text) as { error: { message: string } }).error.message, /no price known for model "mystery-model-9"/);
    assert.equal(up.requests.length, 0);
  });

  it("uses the spare key only after the provider refuses the first, and from then on", async () => {
    const up = await fake("openai", [{ status: 401 }, { text: "ok" }, { text: "ok" }]);
    const m = await startMeter("f", { deep: { baseUrl: up.url, format: "openai", keyFile: keyFile("k6", KEY), spareKeyFile: keyFile("k6s", SPARE) } });
    const token = String((await control(m.socket, "POST", "/runs", { run: "s", capUsd: 1 })).json.token);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 200);
    assert.equal((await post(`${m.base}/deep/chat/completions`, { authorization: `Bearer ${token}` }, chat())).status, 200);
    assert.deepEqual(up.requests.map((q) => q.headers.authorization), [`Bearer ${KEY}`, `Bearer ${SPARE}`, `Bearer ${SPARE}`]);
  });

  it("won't start with a key file others can read", () => {
    const config: MeterConfig = { listen: [], control: join(dir.path, "g.sock"), stateDir: join(dir.path, "g-state"), dayCapUsd: 1, upstreams: { deep: { baseUrl: "http://127.0.0.1:9", format: "openai", keyFile: keyFile("k7", KEY, 0o644) } } };
    assert.throws(() => new Meter(config), /can be read by others \(mode 644\): a key file must be 600/);
  });

  it("carries a whole Invincible-agent run, which never sees the provider's key", async () => {
    const up = await fake("openai", turns(3, { text: "Hello from the model." }));
    const m = await startMeter("h", { deep: { baseUrl: up.url, format: "openai", keyFile: keyFile("k8", KEY) } });
    const token = String((await control(m.socket, "POST", "/runs", { run: "ia", capUsd: 0.5 })).json.token);
    const run = spawn(process.execPath, [join(ROOT, "src", "cli.ts"), "-p", "Say hello.", "--json", "--model", "deepseek-flash", "--provider", "openai", "--base-url", `${m.base}/deep`, "--api-key-env", "RUN_TOKEN", "--max-budget-usd", "0.5"], {
      cwd: dir.path,
      env: { PATH: process.env.PATH ?? "", HOME: dir.path, RUN_TOKEN: token },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    run.stdout.setEncoding("utf8");
    run.stdout.on("data", (d: string) => (out += d));
    const code = await new Promise<number | null>((resolve) => run.on("close", resolve));
    assert.equal(code, 0, out.slice(-500));
    const final = out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { type: string; cost_usd?: number }).find((e) => e.type === "final")!;
    assert.ok(up.requests.every((q) => q.headers.authorization === `Bearer ${KEY}`), "the provider always got the real key");
    const closed = await control(m.socket, "DELETE", `/runs/${token}`);
    assert.ok(Math.abs(Number(closed.json.spentUsd) - (final.cost_usd ?? -1)) < 1e-12, `the proxy's count (${String(closed.json.spentUsd)}) is IA's own (${final.cost_usd})`);
  });
});
